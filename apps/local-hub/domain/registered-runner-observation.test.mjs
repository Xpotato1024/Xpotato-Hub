import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { generateKeyPairSync, sign, verify, X509Certificate } from 'node:crypto';
import { once } from 'node:events';
import { Agent } from 'node:https';
import { mkdtemp, rm, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import test from 'node:test';
import { createHeadlessMcp } from '../mcp/headless-launcher.mjs';
import { execute, localProjectId, writeData } from '../storage/store.mjs';
import { GIT_PROFILE } from '../../local-runner/git-contract.mjs';
import { openHub } from '../../local-runner/storage.mjs';
import { runnerRequest } from '../../local-runner/transport.mjs';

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
  skip:spawnSync(openssl,['version'],{stdio:'ignore'}).status!==0 && 'OpenSSL unavailable',
}, async t => {
  const temp=await mkdtemp(join(tmpdir(),'hub-observation-canonical-'));
  const dataPath=join(temp,'ledger.json');
  const queue=openHub(join(temp,'runner.sqlite'));
  const agent=new Agent({keepAlive:true,maxSockets:1,maxCachedSessions:0});
  let listener;
  t.after(async()=>{
    agent.destroy();if(listener?.listening)await new Promise(r=>listener.close(r));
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
  const submitted=await launched.controller.submit({taskId,ticketId:binding.ticketId},actor);
  const wireBinding={taskId,runId,fence,attemptId:submitted.attemptId};
  const challenge=()=>runnerRequest(config,'observation',{action:'challenge',...wireBinding},agent);
  await assert.rejects(challenge(),{status:403}); // lease alone, even confirmed, cannot gain activity
  await runnerRequest(config,'claim',{gitProfile:GIT_PROFILE});
  await runnerRequest(config,'start',{workId:submitted.workId,attemptId:submitted.attemptId});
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
});
