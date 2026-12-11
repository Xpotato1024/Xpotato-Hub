import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { generateKeyPairSync, sign, verify, X509Certificate } from 'node:crypto';
import { once } from 'node:events';
import { Agent } from 'node:https';
import { mkdtemp, rm, readFile, realpath, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import {dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import test from 'node:test';
import { createHeadlessMcp } from '../mcp/headless-launcher.mjs';
import { execute, localProjectId, writeData } from '../storage/store.mjs';
import { GIT_PROFILE } from '../../local-runner/git-contract.mjs';
import { openHub } from '../../local-runner/storage.mjs';
import { SCOPE, sumBrief } from '../../local-runner/protocol.mjs';
import { createRunnerServer, runnerRequest } from '../../local-runner/transport.mjs';
import { fixedGitObserver } from '../../local-runner/fixed-git-observer.mjs';
import { request } from 'node:http';
import { performance } from 'node:perf_hooks';
import { DatabaseSync } from 'node:sqlite';
import { startLocalHubRuntime } from '../local-runtime.mjs';
import { createTailnetTaskProxy } from '../tailnet-task-edit-proxy.mjs';

const openssl=process.env.HUB_PILOT_OPENSSL ?? 'openssl';
function certificate() {
  const proc=spawnSync(openssl,['req','-x509','-newkey','ec','-pkeyopt','ec_paramgen_curve:P-256','-noenc','-days','1',
    '-subj','/CN=registered-observation','-addext','subjectAltName=IP:127.0.0.1','-keyout','-','-out','-'],{encoding:'utf8'});
  assert.equal(proc.status,0,proc.error?.message ?? proc.stderr);
  return {key:proc.stdout.match(/-----BEGIN PRIVATE KEY-----[\s\S]+?-----END PRIVATE KEY-----/u)[0],
    cert:proc.stdout.match(/-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----/u)[0]};
}

async function afterObservedChild(onStart) {
  const pinnedWsFixture=process.env.HUB_TEST_WS_FIXED_GIT_FIXTURE;
  if (pinnedWsFixture) {
    const {runFixedGitFixture}=await import(pathToFileURL(pinnedWsFixture));
    return runFixedGitFixture({onStart,onFinish(){}});
  }
  const child=spawn(process.execPath,['-e',"process.stdout.write('ready'); process.stdin.resume();"],{stdio:['pipe','pipe','ignore']});
  try {
    const [chunk]=await once(child.stdout,'data');
    assert.equal(chunk.toString(),'ready');
    await onStart();
  } finally {
    const exited=once(child,'exit');child.stdin.end();await exited;
  }
}

test('one host opt-in mTLS observation reads real signed fixture lease and recorded Runner start without extending it', {
  timeout:10000, skip:spawnSync(openssl,['version'],{stdio:'ignore'}).status!==0 && 'OpenSSL unavailable',
}, async t => {
  const temp=await realpath(await mkdtemp(join(tmpdir(),'hub-observation-canonical-')));
  const dataPath=join(temp,'ledger.json');
  const queue=openHub(join(temp,'runner.sqlite'));
  const agent=new Agent({keepAlive:true,maxSockets:1,maxCachedSessions:0});
  let listener, runtime, proxy;
  t.after(async()=>{
    agent.destroy();
    if(proxy?.listening)await new Promise(r=>proxy.close(r));
    if(runtime) { await runtime.close(); await runtime.closed; }
    if(listener?.listening)await new Promise(r=>listener.close(r));
    queue.close();await rm(temp,{recursive:true,force:true});
  });
  const taskId='canonical-task',project='Synthetic project',runnerId='fixture-runner',repoId='fixture-repo';
  const at=new Date().toISOString();
  await writeData(dataPath,{schemaVersion:1,revision:1,seededAt:at,updatedAt:at,sourceNote:'synthetic',sourceThread:null,history:[],
    tasks:[{id:taskId,project,title:'Check pinned revision',status:'未確認',nextAction:'Verify',owner:'fixture',deadline:null,
      updatedAt:at,verifiedAt:null,sourceUrl:null,progressThread:null,progressRef:null,notes:'',completionNote:''}]});
  const projectId=localProjectId(project);
  const policy={environment:'LLM-01',scope:'git-preflight-readonly',approvalRef:'fixture-approval',
    executionApproved:true,authorizedKinds:['agent'],nextAction:'Verify'};
  const actor={id:'fixture-orch',role:'orchestrator',kind:'agent',taskIds:[taskId],allowedEnvironments:['LLM-01'],projectId};
  await execute(dataPath,{taskId,revision:1,operation:'register',commandId:'register-fixture',reason:'fixture',...policy});
  const claim=await execute(dataPath,{taskId,revision:2,operation:'claim',commandId:'claim-fixture',reason:'fixture',leaseMs:60000},actor);
  const {runId,fence}=claim.receipt;
  const client=certificate(),serverCert=certificate();
  const x509=new X509Certificate(client.cert);
  const peer={fingerprint:x509.fingerprint256,validFrom:Date.parse(x509.validFrom),validTo:Date.parse(x509.validTo)};
  queue.join(peer,queue.invite(runnerId).token);
  queue.approve(runnerId,peer.fingerprint);
  queue.approveGit(runnerId,peer.fingerprint,repoId);
  const binding={ticketId:'fixture-ticket',planVersion:1,projectId,taskId,actorId:actor.id,approvalRef:policy.approvalRef,
    environment:policy.environment,scope:policy.scope,intentRef:'fixture-brief',runId,fence,runnerId,
    fingerprint:peer.fingerprint,repoId,expectedSha:'b'.repeat(40),profile:GIT_PROFILE};
  const {privateKey,publicKey}=generateKeyPairSync('ed25519');
  const signedBody=Buffer.from(JSON.stringify({binding,expiresAtMs:Date.now()+60000}));
  const signature=sign(null,signedBody,privateKey);
  let revoked=false;
  const host={projectId,action:GIT_PROFILE,queue,authenticate:()=>actor,
    readVerifiedRunner:name=>name===runnerId?peer:null,
    readStandingTicket(selector) {
      if(revoked || selector.taskId!==taskId || selector.ticketId!==binding.ticketId ||
          !verify(null,signedBody,publicKey,signature)) return null;
      return {principal:actor,ticket:JSON.parse(signedBody),intentRef:binding.intentRef,planVersion:binding.planVersion};
    },
  };
  assert.equal(createHeadlessMcp({dataPath,host}).createRunnerTransport,undefined);
  const launched=createHeadlessMcp({dataPath,host:{...host,workerObservation:{staleAfterMs:2000,challengeTtlMs:1000}}});
  listener=launched.createRunnerTransport(serverCert);
  assert.throws(()=>launched.createRunnerTransport(serverCert),/already configured/u);
  await once(listener.listen(0,'127.0.0.1'),'listening');
  const config={...client,ca:serverCert.cert,url:'https://127.0.0.1:'+listener.address().port};
  // The fixed listener has no generic enrollment/profile or legacy start/result surface.
  const auxiliary=certificate();
  const otherCert=new X509Certificate(auxiliary.cert);
  const otherPeer={fingerprint:otherCert.fingerprint256,validFrom:Date.parse(otherCert.validFrom),validTo:Date.parse(otherCert.validTo)};
  const otherRunner='ordinary-fixture';
  queue.join(otherPeer,queue.invite(otherRunner).token);
  queue.approve(otherRunner,otherPeer.fingerprint);
  const ordinary=queue.dispatch(otherRunner,'ordinary-fixture-work',sumBrief('17, 25'));
  const otherConfig={...config,...auxiliary};
  await assert.rejects(runnerRequest(config,'status'),{status:404});
  await assert.rejects(runnerRequest(config,'join'),{status:404});
  await assert.rejects(runnerRequest(config,'host-memory-opt-in'),{status:404});
  for (const request of [{},{reviewProfile:'fixture'},{hostMemoryProfile:'fixture'}]) {
    await assert.rejects(runnerRequest(otherConfig,'claim',request),{status:400});
  }
  assert.equal(await runnerRequest(otherConfig,'claim',{gitProfile:GIT_PROFILE}),null);
  const otherBefore=queue.inspect().tasks.find(task=>task.workId===ordinary.workId);
  assert.equal(otherBefore.startedAt,null);
  const ordinaryServer=createRunnerServer(queue,serverCert);
  await once(ordinaryServer.listen(0,'127.0.0.1'),'listening');
  try {
    const generalConfig={...otherConfig,url:'https://127.0.0.1:'+ordinaryServer.address().port};
    const normal=await runnerRequest(generalConfig,'claim');
    assert.equal(normal.workId,ordinary.workId);
    const legacy={workId:normal.workId,attemptId:normal.attemptId};
    await assert.rejects(runnerRequest(otherConfig,'start',legacy),{status:403});
    await assert.rejects(runnerRequest(otherConfig,'result',{...legacy,result:{status:'completed',answer:42}}),{status:403});
    assert.equal(queue.inspect().tasks.find(task=>task.workId===ordinary.workId).startedAt,null);
    await runnerRequest(generalConfig,'start',legacy);
    await runnerRequest(generalConfig,'result',{...legacy,result:{status:'completed',answer:42}});
    assert.equal(queue.inspect().tasks.find(task=>task.workId===ordinary.workId).result.answer,42);
  } finally { await new Promise(resolve=>ordinaryServer.close(resolve)); }

  const submitted=await launched.controller.submit({taskId,ticketId:binding.ticketId},actor);
  const wireBinding={taskId,runId,fence,attemptId:submitted.attemptId};
  const challenge=()=>runnerRequest(config,'observation',{action:'challenge',...wireBinding},agent);
  await assert.rejects(challenge(),{status:403}); // lease alone, even confirmed, cannot gain activity
  revoked=true;
  await assert.rejects(runnerRequest(config,'claim',{gitProfile:GIT_PROFILE}),{status:403});
  revoked=false;
  const claimed=await runnerRequest(config,'claim',{gitProfile:GIT_PROFILE});
  assert.equal(claimed.profile,GIT_PROFILE);
  assert.equal(claimed.attemptId,submitted.attemptId);
  assert.deepEqual(await runnerRequest(config,'claim',{gitProfile:GIT_PROFILE}),claimed);
  await assert.rejects(runnerRequest(otherConfig,'start',{
    workId:submitted.workId,attemptId:submitted.attemptId}),{status:403});
  const acknowledged={workId:submitted.workId,attemptId:submitted.attemptId};
  Object.assign(acknowledged,await runnerRequest(config,'start',acknowledged));
  const before=await readFile(dataPath);
  const escaped=await challenge();
  assert.deepEqual(Object.keys(escaped).sort(),['challenge','generation']); // no fake observation in the challenge
  await afterObservedChild(async()=>{
    const fresh=await challenge();
    const body={action:'receipt',...wireBinding,...fresh,kind:'spawned',seq:1};
    assert.deepEqual(await runnerRequest(config,'observation',body,agent),{accepted:true});
    assert.deepEqual(await runnerRequest(config,'observation',body,agent),{accepted:false});
  });
  revoked=true;
  await assert.rejects(challenge(),{status:403});
  assert.deepEqual(await readFile(dataPath),before);
  assert.equal(queue.readRegisteredGit(submitted.workId).completedAt,null);
  revoked=false;
  agent.destroy();await new Promise(resolve=>listener.close(resolve));
  const trustedRuntime={port:0,tls:serverCert,host:{...host,workerObservation:{staleAfterMs:300,challengeTtlMs:250}}};
  const publicOrigin='https://hub.tailfixture.ts.net:48443', ownerLogin='owner@example.invalid';
  const deviceProfilesPath=join(temp,'profiles.json');
  await writeFile(deviceProfilesPath,JSON.stringify({version:1,devices:[
    {id:runnerId,kind:'desktop'},{id:'unobserved-runner',kind:'desktop'},
  ]}));
  const readEndpointCounts=async () => {
    const response=await fetch('http://127.0.0.1:'+runtime.viewer.address().port+'/api/local/runner-management');
    assert.equal(response.status,200);
    return Object.fromEntries((await response.json()).endpoints.map(row=>[row.name,row.activeObservedGitJobs]));
  };
  async function startOwnerRoute() {
    runtime=await startLocalHubRuntime({dataPath,port:0,viewerOptions:{deviceProfilesPath}},trustedRuntime);
    config.url='https://127.0.0.1:'+runtime.runner.address().port;
    proxy=createTailnetTaskProxy({publicOrigin,ownerLogin,backendPort:runtime.viewer.address().port});
    await once(proxy.listen(0,'127.0.0.1'),'listening');
  }
  function readOwner(login = ownerLogin, target = taskId) {
    return new Promise((resolve,reject) => {
      const req=request({host:'127.0.0.1',port:proxy.address().port,path:'/api/tasks?id='+target,
        headers:{ Host:new URL(publicOrigin).host, 'Tailscale-User-Login':login }}, async response => {
        const chunks=[];
        for await(const chunk of response)chunks.push(chunk);
        resolve({status:response.statusCode,body:response.statusCode === 200 ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : null});
      });
      req.on('error',reject).end();
    });
  }
  await startOwnerRoute();
  assert.equal((await readOwner()).body.fixedGitObservation,undefined);
  assert.deepEqual(await readEndpointCounts(),{[runnerId]:null,'unobserved-runner':null});
  const trusted=fixedGitObserver(local => {
    if (!verify(null,signedBody,publicKey,signature)) return null;
    const {binding:authorized,expiresAtMs}=JSON.parse(signedBody);
    const {projectId,taskId,runId,fence,runnerId,fingerprint,repoId,expectedSha,profile}=authorized;
    return {...local,projectId,taskId,runId,fence,runnerId,fingerprint,repoId,expectedSha,profile,expiresAtMs};
  });
  const assignment={profile:GIT_PROFILE,repoId,expectedSha:binding.expectedSha};
  const observation=await trusted({config,acknowledged,assignment});
  assert.ok(observation);
  await new Promise(resolve=>setTimeout(resolve,8));
  const child=spawn(process.execPath,['-e','process.stdin.resume()'],{stdio:['pipe','ignore','ignore']});
  observation.child(child);
  try {
    let shown;
    const deadline=Date.now()+500;
    do {
      shown=(await readOwner()).body.fixedGitObservation;
      if(shown)break;
      await new Promise(resolve=>setTimeout(resolve,8));
    } while(Date.now()<deadline);
    assert.equal(shown?.registeredMachine,runnerId);
    assert.deepEqual(Object.keys(shown).sort(),['registeredMachine','serverObservedAtMs','status']);
    assert.equal(shown.status,'fresh');
    assert.deepEqual(await readEndpointCounts(),{[runnerId]:1,'unobserved-runner':null});
    let stale;
    const staleDeadline=Date.now()+1000;
    do {
      stale=(await readOwner()).body.fixedGitObservation;
      if(stale?.status==='stale')break;
      await new Promise(resolve=>setTimeout(resolve,16));
    } while(Date.now()<staleDeadline);
    assert.deepEqual(stale,{...shown,status:'stale'});
    assert.deepEqual(await readEndpointCounts(),{[runnerId]:0,'unobserved-runner':null});
    revoked=true;
    assert.equal((await readOwner()).body.fixedGitObservation,undefined);
    assert.deepEqual(await readEndpointCounts(),{[runnerId]:null,'unobserved-runner':null});
    revoked=false;
    assert.equal((await readOwner('other@example.invalid')).status,403);
    assert.equal((await readOwner(ownerLogin,'unrelated-task')).status,404);
  } finally {
    const exited=once(child,'exit');
    child.stdin.end();await exited;await observation.close();
  }
  const proof={status:'matched',headSha:binding.expectedSha,dirty:false};
  await runnerRequest(config,'result',{workId:submitted.workId,attemptId:submitted.attemptId,result:proof});
  await new Promise(resolve=>proxy.close(resolve));await runtime.close();await runtime.closed;
  await startOwnerRoute();
  assert.equal(await trusted({config,acknowledged,assignment}),null);
  const terminal=(await readOwner()).body;
  assert.equal(terminal.fixedGitObservation,undefined);
  assert.deepEqual(await readEndpointCounts(),{[runnerId]:null,'unobserved-runner':null});
  assert.equal(terminal.latestRun.registeredResult,'success');
  assert.ok(queue.readRegisteredGit(submitted.workId).completedAt);
});

async function openSmallManagementBrowser(root, origin, registerCleanup) {
  const edge=process.env.HUB_QA_EDGE;
  if(!edge)return null;
  const profile=join(root,'edge-390');
  const browser=spawn(edge,['--headless=new','--remote-debugging-port=0','--disable-background-networking',
    '--disable-sync','--disable-component-update','--no-first-run','--user-data-dir='+profile,'about:blank'],
    {windowsHide:true,stdio:'ignore'});
  const browserClosed = new Promise(resolve => browser.once('close', resolve));
  let ws, serial=0;
  registerCleanup(async()=>{
    if(ws?.readyState===WebSocket.OPEN){
      ws.send(JSON.stringify({id:9999,method:'Browser.close'}));
      await new Promise(resolve=>setTimeout(resolve,125));
      ws.close();
    }
    if(browser.exitCode===null && browser.signalCode===null)browser.kill();
    await browserClosed;
  });
  let port;
  for(let i=0;i<80&&!port;i++){
    try{port=(await readFile(join(profile,'DevToolsActivePort'),'utf8')).split(/\r?\n/)[0];}
    catch{await new Promise(resolve=>setTimeout(resolve,50));}
  }
  assert.ok(port,'isolated browser did not start');
  const tab=(await(await fetch('http://127.0.0.1:'+port+'/json/list')).json()).find(item=>item.type==='page');
  ws=new WebSocket(tab.webSocketDebuggerUrl);await once(ws,'open');
  const rpc=(method,params={})=>new Promise((resolve,reject)=>{
    const id=++serial;
    const finish=event=>{
      const message=JSON.parse(event.data);
      if(message.id!==id)return;
      clearTimeout(timer);ws.removeEventListener('message',finish);
      if(message.error||message.result?.exceptionDetails)reject(Error(method+': invalid result'));
      else resolve(message.result);
    };
    const timer=setTimeout(()=>{ws.removeEventListener('message',finish);reject(Error(method+': timeout'));},2500);
    ws.addEventListener('message',finish);ws.send(JSON.stringify({id,method,params}));
  });
  const evaluate=async expression=>(await rpc('Runtime.evaluate',{expression,returnByValue:true})).result.value;
  const waitFor=async expression=>{
    for(let i=0;i<35;i++){
      if(await evaluate(expression))return;
      await new Promise(resolve=>setTimeout(resolve,30));
    }
    assert.fail('Management UI did not render expected endpoint state');
  };
  await rpc('Emulation.setDeviceMetricsOverride',{width:390,height:844,deviceScaleFactor:1,mobile:true});
  await rpc('Page.navigate',{url:origin+'/management'});
  await waitFor('document.querySelector("[data-device=fixture-a] .management-observation-summary") != null');
  return {evaluate,waitFor};
}
test('ordinary management reads two independent authenticated endpoints without cross-counting stale or revoked work', {
  timeout:12000, skip:spawnSync(openssl,['version'],{stdio:'ignore'}).status!==0 && 'OpenSSL unavailable',
}, async t => {
  const root=await realpath(await mkdtemp(join(tmpdir(),'hub-mixed-endpoint-observation-')));
  const dataPath=join(root,'ledger.json'),deviceProfilesPath=join(root,'profiles.json');
  const queue=openHub(join(root,'runner.sqlite'));
  const serverCert=certificate();
  const {privateKey,publicKey}=generateKeyPairSync('ed25519');
  const labels=['fixture-a','fixture-b','fixture-unobserved'];
  const project='Synthetic two-endpoint project',projectId=localProjectId(project),repoId='fixture-readonly';
  const taskIds=['fixture-task-a','fixture-task-b'];
  const actor={id:'fixture-orch',role:'orchestrator',kind:'agent',taskIds,allowedEnvironments:['LLM-01'],projectId};
  const policy={environment:'LLM-01',scope:'git-preflight-readonly',approvalRef:'fixture-approval',
    executionApproved:true,authorizedKinds:['agent'],nextAction:'Verify'};
  const runners=new Map(), tickets=new Map(), revoked=new Set(), children=[];
  const wait=ms=>new Promise(resolve=>setTimeout(resolve,ms));
  // Only receiver freshness uses this fixture-controlled monotonic clock.
  // Keep real elapsed time for mTLS, signed ticket expiry and the child process.
  const staleAfterMs=900, staggerMs=325;
  // Use an integer origin so exact threshold assertions cannot round below it.
  let receiverNow=0;
  t.mock.method(performance,'now',()=>receiverNow);
  let runtime, closeBrowser;
  t.after(async()=>{
    await closeBrowser?.();
    for(const {child,closed,producer} of children){
      if(child.exitCode===null && child.signalCode===null) child.stdin.end();
      await closed;await producer.close();
    }
    if(runtime) { await runtime.close();await runtime.closed; }
    queue.close();
    assert.equal(await realpath(root), root);
    assert.equal(dirname(root), await realpath(tmpdir()));
    await rm(root,{recursive:true,force:true,maxRetries:7,retryDelay:200});
  });
  const at=new Date().toISOString();
  await writeData(dataPath,{schemaVersion:1,revision:1,seededAt:at,updatedAt:at,sourceNote:'synthetic',sourceThread:null,history:[],
    tasks:taskIds.map(id=>({id,project,title:'Check fixture',status:'未確認',nextAction:'Verify',owner:'Fixture',
      updatedAt:at,verifiedAt:null,deadline:null,sourceUrl:null,progressThread:null,progressRef:null,notes:'',completionNote:''}))});
  await writeFile(deviceProfilesPath,JSON.stringify({version:1,devices:labels.map(id=>({id,kind:'desktop'}))}));
  for(const [i,taskId] of taskIds.entries()){
    const runnerId=labels[i],client=certificate(),x509=new X509Certificate(client.cert);
    const peer={fingerprint:x509.fingerprint256,validFrom:Date.parse(x509.validFrom),validTo:Date.parse(x509.validTo)};
    runners.set(runnerId,{peer,client});
    queue.join(peer,queue.invite(runnerId).token);queue.approve(runnerId,peer.fingerprint);queue.approveGit(runnerId,peer.fingerprint,repoId);
    const revision=1+(i*2),ticketId='fixture-ticket-'+i;
    await execute(dataPath,{taskId,revision,operation:'register',commandId:'register-'+i,reason:'fixture',...policy});
    const claim=await execute(dataPath,{taskId,revision:revision+1,operation:'claim',commandId:'claim-'+i,reason:'fixture',leaseMs:60000},actor);
    const {runId,fence}=claim.receipt;
    const binding={ticketId,planVersion:1,projectId,taskId,actorId:actor.id,approvalRef:policy.approvalRef,
      environment:policy.environment,scope:policy.scope,intentRef:'brief-'+i,runId,fence,runnerId,
      fingerprint:peer.fingerprint,repoId,expectedSha:'c'.repeat(40),profile:GIT_PROFILE};
    const body=Buffer.from(JSON.stringify({binding,expiresAtMs:Date.now()+60000}));
    tickets.set(ticketId,{body,signature:sign(null,body,privateKey)});
  }
  const readTicket=id=>{
    const value=tickets.get(id);
    if(!value || revoked.has(id) || !verify(null,value.body,publicKey,value.signature))return null;
    return JSON.parse(value.body);
  };
  let reconcileOnRead;
  const host={projectId,action:GIT_PROFILE,queue,authenticate:()=>actor,
    workerObservation:{staleAfterMs,challengeTtlMs:800},
    readVerifiedRunner:name=>runners.get(name)?.peer ?? null,
    readStandingTicket(selector){
      const ticket=readTicket(selector.ticketId);
      if(!ticket || ticket.binding.taskId!==selector.taskId || ticket.binding.projectId!==selector.projectId)return null;
      if (selector.taskId === taskIds[1]) reconcileOnRead?.();
      return {principal:actor,ticket,intentRef:ticket.binding.intentRef,planVersion:ticket.binding.planVersion};
    },
  };
  const snapshotPath=join(root,'snapshot.sqlite');
  const sourceDb=new DatabaseSync(join(root,'runner.sqlite'));
  try { sourceDb.prepare('VACUUM INTO ?').run(snapshotPath); }
  finally { sourceDb.close(); }
  const writableSnapshot=new DatabaseSync(snapshotPath);
  try { writableSnapshot.exec('PRAGMA journal_mode=DELETE;'); }
  finally { writableSnapshot.close(); }
  runtime=await startLocalHubRuntime({dataPath,port:0,viewerOptions:{deviceProfilesPath,runnerSnapshotPath:snapshotPath}},
    {port:0,tls:serverCert,host});
  const origin='http://127.0.0.1:'+runtime.viewer.address().port;
  async function counts(path='/api/local/runner-management'){
    const response=await fetch(origin+path);
    assert.equal(response.status,200);
    const data=await response.json();
    return data.endpoints.map(row=>row.activeObservedGitJobs);
  }
  async function until(expected){
    const deadline=Date.now()+2500;
    let actual;
    do {
      actual=await counts();
      if(actual.every((value,index)=>value===expected[index]) && actual.length===expected.length)return;
      await wait(12);
    }while(Date.now()<deadline);
    assert.deepEqual(actual,expected);
  }
  assert.deepEqual(await counts(),[null,null,null]);
  const browser=await openSmallManagementBrowser(root,origin,cleanup=>{closeBrowser=cleanup;});
  const aiLabel='AIワーカー: 観測未接続';
  const card=id=>'document.querySelector("[data-device='+id+']")';
  const aiAt=id=>card(id)+'.querySelector(".management-observation-summary").textContent.includes('+JSON.stringify(aiLabel)+')';
  const height=id=>browser.evaluate(card(id)+'.getBoundingClientRect().height');
  let compactA, fullA;
  if(browser){
    await browser.waitFor(aiAt('fixture-a')+' && '+aiAt('fixture-b')+' && !'+aiAt('fixture-unobserved'));
    compactA=await height('fixture-a');
    await browser.evaluate(card('fixture-a')+'.querySelector("details").open=true');
    fullA=await height('fixture-a');
    assert.ok(fullA>compactA);
    assert.equal(await browser.evaluate('innerWidth'),390);
  }
  async function open(i){
    const ticketId='fixture-ticket-'+i,taskId=taskIds[i];
    const assignment={profile:GIT_PROFILE,repoId,expectedSha:readTicket(ticketId).binding.expectedSha};
    const cfg={...runners.get(labels[i]).client,ca:serverCert.cert,url:'https://127.0.0.1:'+runtime.runner.address().port};
    const {workId,attemptId}=await runtime.controller.submit({taskId,ticketId},actor);
    await runnerRequest(cfg,'claim',{gitProfile:GIT_PROFILE});
    const start=await runnerRequest(cfg,'start',{workId,attemptId});
    const resolver=fixedGitObserver(acknowledged=>{
      const ticket=readTicket(ticketId);
      if(!ticket)return null;
      const {projectId,taskId,runId,fence,runnerId,fingerprint,repoId,expectedSha,profile}=ticket.binding;
      return {...acknowledged,projectId,taskId,runId,fence,runnerId,fingerprint,repoId,expectedSha,profile,
        expiresAtMs:ticket.expiresAtMs};
    });
    const producer=await resolver({config:cfg,acknowledged:{workId,attemptId,...start},assignment});
    assert.ok(producer);
    await wait(12);
    const child=spawn(process.execPath,['-e','process.stdin.resume()'],{stdio:['pipe','ignore','ignore']});
    const closed=once(child,'exit');
    children.push({child,closed,producer});
    producer.child(child);
    return {workId,attemptId};
  }
  await open(0);await until([1,null,null]);
  receiverNow+=staggerMs;
  const second=await open(1);await until([1,1,null]);
  assert.deepEqual(await counts('/api/local/runner-management?project='+SCOPE.projectId),[1,1,null],
    'endpoint counts are canonical and not recomputed from filtered/project snapshot rows');
  const reload=()=>browser.evaluate('document.querySelector("#management-reload").click()');
  if(browser){
    await reload();
    const observed='稼働を観測した Git 事前確認: 1 件';
    const observedAt=id=>card(id)+'.querySelector(".management-observation-summary").textContent.includes('+JSON.stringify(observed)+')';
    await browser.waitFor(observedAt('fixture-a')+' && '+observedAt('fixture-b')+' && !'+observedAt('fixture-unobserved'));
    const summary=card('fixture-a')+'.querySelector(".management-observation-summary")';
    const lines=()=>browser.evaluate('[...'+summary+'.querySelectorAll("p")].map(p=>p.textContent)');
    const before=await lines();
    assert.equal(before.length,3);
    assert.match(before[1],/^Git 事前確認の最終観測 · /u);
    assert.equal(before[2],aiLabel);
    const observedHeight=await height('fixture-a');
    const snapshot=new DatabaseSync(snapshotPath);
    try { snapshot.exec('ALTER TABLE runners DROP COLUMN cert_until;'); }
    finally { snapshot.close(); }
    await reload();
    await browser.waitFor('!'+aiAt('fixture-a')+' && '+observedAt('fixture-a'));
    assert.deepEqual(await lines(),before.slice(0,2));
    assert.equal(await height('fixture-a'),observedHeight,
      'expanded card changed height when only the provider label disappeared after an observation');
    const restored=new DatabaseSync(snapshotPath);
    try {
      restored.exec('ALTER TABLE runners ADD COLUMN cert_until INTEGER;');
      restored.prepare('UPDATE runners SET cert_until = ?').run(Date.now()+60000);
    } finally { restored.close(); }
  }
  receiverNow+=staleAfterMs-staggerMs-1;
  await until([1,1,null]);
  receiverNow+=1;
  await until([0,1,null]);
  revoked.add('fixture-ticket-0');
  await until([null,1,null]);
  revoked.add('fixture-ticket-1');
  await until([null,null,null]);
  revoked.delete('fixture-ticket-1');
  assert.deepEqual(await counts(),[null,1,null]);
  reconcileOnRead=()=>{
    reconcileOnRead=undefined;
    queue.reconcile(labels[1],second.workId,second.attemptId,'stopped-confirmed','fixture owner confirmed');
  };
  assert.deepEqual(await counts(),[null,null,null],
    'a fresh receipt must not count when the current queue read sees reconciliation');
  assert.equal(queue.readRegisteredGit(second.workId).reconciliation.disposition,'stopped-confirmed');
  if(browser){
    const source=new DatabaseSync(snapshotPath);
    try { source.exec('ALTER TABLE runners DROP COLUMN cert_until;'); }
    finally { source.close(); }
    await reload();
    await browser.waitFor('!'+aiAt('fixture-a')+' && !'+aiAt('fixture-b'));
    assert.equal(await height('fixture-a'),fullA,'expanded card changed height when provider label disappeared');
    await browser.evaluate(card('fixture-a')+'.querySelector("details").open=false');
    assert.equal(await height('fixture-a'),compactA,'compact card changed height when provider label disappeared');
    assert.equal(await browser.evaluate('document.documentElement.scrollWidth <= 390'),true);
  }
});
