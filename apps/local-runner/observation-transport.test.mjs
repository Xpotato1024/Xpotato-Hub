import { strict as assert } from 'node:assert';
import { spawn, spawnSync } from 'node:child_process';
import { X509Certificate } from 'node:crypto';
import { once } from 'node:events';
import { Agent, request } from 'node:https';
import test from 'node:test';
import { createWorkerObservationReceiver } from '../../packages/hub-contracts/worker-observation-receiver.mjs';
import { createRunnerServer } from './transport.mjs';
import { PREFIX } from './protocol.mjs';
import { bindFixedGitObservation, fixedGitObserver } from './fixed-git-observer.mjs';
import { GIT_PROFILE, registeredGitWorkId } from './git-contract.mjs';

const openssl = process.env.HUB_PILOT_OPENSSL ?? 'openssl';
function cert() {
  const proc = spawnSync(openssl, ['req','-x509','-newkey','ec','-pkeyopt','ec_paramgen_curve:P-256',
    '-noenc','-days','1','-subj','/CN=observation-fixture','-addext','subjectAltName=IP:127.0.0.1',
    '-keyout','-','-out','-'], {encoding:'utf8'});
  assert.equal(proc.status,0,proc.error?.message ?? proc.stderr);
  return { key:proc.stdout.match(/-----BEGIN PRIVATE KEY-----[\s\S]+?-----END PRIVATE KEY-----/u)[0],
    cert:proc.stdout.match(/-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----/u)[0] };
}

test('only opted-in Runner observation reuses authenticated connection, prior generation cannot restore stale', {timeout:12000}, async t => {
  const serverIdentity=cert(), runnerIdentity=cert(), impostor=cert();
  const pinned=new X509Certificate(runnerIdentity.cert).fingerprint256;
  const binding={taskId:'fixture-task',attemptId:'fixture-attempt',runId:'fixture-run',fence:1};
  const requestBinding={action:'challenge',...binding};
  let now=0, permitted=true, resolverHits=0, mutationCalls=0;
  const projection=createWorkerObservationReceiver({ ...binding, reportedModel:'fixture-model',reportedHost:'fixture-runner' },{
    staleAfterMs:30,challengeTtlMs:10,now:()=>now,authorizeConnection:()=>permitted,
  });
  const hub={status:identity=>({state:identity.fingerprint===pinned?'active':'unknown'}),
    start(){mutationCalls++;},result(){mutationCalls++;}};
  function resolve(identity, selected) {
    resolverHits++;
    return permitted && identity.fingerprint===pinned &&
      Object.keys(binding).every(key=>selected[key]===binding[key]) ? projection : null;
  }
  const server=createRunnerServer(hub,serverIdentity,{resolveObservationReceiver:resolve});
  const unconfigured=createRunnerServer(hub,serverIdentity);
  for (const s of [server,unconfigured]) await once(s.listen(0,'127.0.0.1'),'listening');
  const a=new Agent({keepAlive:true,maxSockets:1,maxCachedSessions:0}),
    b=new Agent({keepAlive:true,maxSockets:1,maxCachedSessions:0});
  t.after(async()=>{a.destroy();b.destroy();for(const s of [server,unconfigured]) await new Promise(r=>s.close(r));});
  function send(headersBody,agent=a,identity=runnerIdentity,target=server,route='observation') {
    return new Promise((res,rej)=>{
      const bytes=Buffer.from(JSON.stringify(headersBody));
      const req=request({host:'127.0.0.1',port:target.address().port,path:PREFIX+route,method:'POST',
        ca:serverIdentity.cert,...identity,agent,headers:{'Content-Type':'application/json','Content-Length':bytes.length}},response=>{
        let data='';response.on('data',chunk=>{data+=chunk;});
        response.on('end',()=>res({status:response.statusCode,connection:response.headers.connection,body:JSON.parse(data)}));
      });
      req.on('error',rej);req.end(bytes);
    });
  }
  assert.equal((await send(requestBinding,false,runnerIdentity,unconfigured)).status,404);
  assert.equal((await send(requestBinding,false,impostor)).status,403);
  assert.equal(resolverHits,0);
  assert.equal((await send({},false,runnerIdentity,server,'status')).connection,'close');
  assert.equal((await send({...requestBinding,unused:'x'.repeat(1024)},false)).status,413);
  const initial=await send(requestBinding);
  assert.equal(initial.connection,'keep-alive');
  const receipt=(issued,kind,seq)=>({action:'receipt',...binding,...issued.body,kind,seq});
  assert.deepEqual((await send(receipt(initial,'spawned',1))).body,{accepted:true});
  const expired=await send(requestBinding);
  now=30;
  assert.deepEqual((await send(receipt(expired,'heartbeat',2))).body,{accepted:false});
  assert.equal(projection.read().status,'stale');
  const previous=await send(requestBinding);
  const current=await send(requestBinding,b);
  assert.notEqual(current.body.generation,previous.body.generation);
  assert.equal((await send(receipt(previous,'heartbeat',2))).status,403);
  assert.equal(projection.read().status,'stale');
  assert.deepEqual((await send(receipt(current,'heartbeat',2),b)).body,{accepted:true});
  assert.deepEqual((await send(receipt(current,'heartbeat',3),b)).body,{accepted:false});
  permitted=false;
  assert.equal((await send(requestBinding,b)).status,403);
  permitted=true;
  const c=new Agent({keepAlive:true,maxSockets:1,maxCachedSessions:0});
  t.after(()=>c.destroy());
  for (let i=0;i<12;i++) assert.equal((await send(requestBinding,c)).status,200);
  assert.equal((await send(requestBinding,c)).status,403);
  assert.equal(mutationCalls,0);
});


test('trusted exact child sender cannot open replacement or terminal slot after receiver restart', {timeout:12000}, async t => {
  const serverIdentity=cert(), runnerIdentity=cert();
  const pinned=new X509Certificate(runnerIdentity.cert).fingerprint256;
  const taskId='fixture-task',projectId='hub-project-'+'a'.repeat(64);
  const runId='run_00000000-0000-0000-0000-000000000001',fence=1;
  const claim={ workId:registeredGitWorkId(projectId,taskId,runId,fence), attemptId:'fixture-attempt', startedAt:Date.now() };
  const assignment={profile:GIT_PROFILE,repoId:'fixture-repo',expectedSha:'b'.repeat(40)};
  const binding={ ...claim, ...assignment, projectId,taskId,runId,fence,runnerId:'fixture-runner',fingerprint:pinned,
    expiresAtMs:Date.now()+30_000 };
  const qualify=(overrides={})=>bindFixedGitObservation({binding,acknowledged:claim,assignment,cert:runnerIdentity.cert,
    nowMs:Date.now(),...overrides});
  assert.ok(qualify());
  for(const bad of [
    {binding:undefined},{binding:{...binding,extra:'not-authority'}},{binding:{...binding,fence:2}},
    {binding:{...binding,projectId:'hub-project-'+'c'.repeat(64)}},
    {binding:{...binding,expiresAtMs:claim.startedAt}},{binding:{...binding,expectedSha:'a'.repeat(40)}},
    {cert:serverIdentity.cert},{acknowledged:{...claim,startedAt:claim.startedAt+1}},
  ]) assert.equal(qualify(bad),null);
  let complete=false, listener;
  const hub={status: identity => ({state:identity.fingerprint===pinned?'active':'unknown'})};
  const current=()=>createWorkerObservationReceiver({ ...binding, reportedModel: 'fixed-git-preflight', reportedHost:'fixture-runner' },
    {staleAfterMs:3000, challengeTtlMs:1000, now:Date.now, authorizeConnection:()=>!complete});
  let receiver=current();
  async function listen() {
    listener=createRunnerServer(hub,serverIdentity,{resolveObservationReceiver: (peer, slot) =>
      !complete && peer.fingerprint===pinned && ['taskId','attemptId','runId','fence'].every(key=>binding[key]===slot[key])
        ? receiver : null});
    await once(listener.listen(0,'127.0.0.1'),'listening');
  }
  await listen();
  t.after(async()=>{if(listener?.listening) await new Promise(resolve=>listener.close(resolve));});
  const config=()=>({url:new URL('https://127.0.0.1:'+listener.address().port),ca:serverIdentity.cert,...runnerIdentity});
  assert.equal(await fixedGitObserver(()=>({...binding,fence:2}))({config:config(),acknowledged:claim,assignment}),null);
  const open=fixedGitObserver(()=>binding);
  const observation=await open({config:config(),acknowledged:claim,assignment});
  assert.ok(observation);
  await new Promise(resolve=>setTimeout(resolve,10));
  const child=spawn(process.execPath,['-e','setTimeout(() => {}, 400)'],{windowsHide:true});
  observation.child(child);
  const deadline=Date.now()+220;
  while(receiver.read().status !== 'spawned' && Date.now()<deadline) await new Promise(resolve=>setTimeout(resolve,10));
  assert.equal(receiver.read().status,'spawned');
  await once(child,'exit');
  await observation.close();
  assert.equal(receiver.read().status,'finished');
  complete=true;
  await new Promise(resolve=>listener.close(resolve));
  receiver=current();
  await listen();
  assert.equal(await open({config:config(),acknowledged:claim,assignment}),null);
});
