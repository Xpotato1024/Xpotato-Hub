import { createHash,generateKeyPairSync,sign } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { createProtectedOwnerServices } from '../protected-owner-services.mjs';
import { openHub } from '../../local-runner/storage.mjs';
import { createSealedResearchEvidenceDryRun } from '../../local-runner/research-evidence-dry-run.mjs';
import { bindResearchAggregate } from '../../../packages/hub-contracts/research-evidence-summary.mjs';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createResearchEvidenceAdoption,createResearchEvidencePreview } from './research-evidence-adoption.mjs';
import { execute, loadData, localProjectId, writeData } from '../storage/store.mjs';
import { localHuman } from './workflow.mjs';

const now = Date.parse('2026-01-02T00:00:10.000Z');
const started = now-2000;
const at = new Date(started).toISOString();
const task = {id:'research-subtask-fixture',project:'Fixture A',title:'Scoped measuring task',status:'未確認',
  nextAction:'確認',owner:'担当',deadline:null,updatedAt:at,verifiedAt:null,sourceUrl:null,
  progressThread:null,progressRef:null,notes:'',completionNote:''};
const actor = {kind:'agent',id:'registered-worker',taskIds:[task.id]};

async function setup(t,close) {
  const dir = await mkdtemp(join(tmpdir(),'research-adoption-fixture-'));
  t.after(async()=>{await close?.();await rm(dir,{recursive:true,force:true,maxRetries:5,retryDelay:100});});
  const dataPath = join(dir,'task-ledger.json');
  await writeData(dataPath,{schemaVersion:1,revision:1,seededAt:at,updatedAt:at,sourceNote:'fixture',
    sourceThread:null,tasks:[task],history:[]});
  await execute(dataPath,{operation:'register',commandId:'register-fixture',revision:1,taskId:task.id,
    reason:'fixture',environment:'LLM-01',authorizedKinds:['agent'],scope:'bounded approved input',
    approvalRef:'exact-fixture-approval',executionApproved:true,nextAction:'fixture'},localHuman,{now:started});
  const claimed = await execute(dataPath,{operation:'claim',commandId:'claim-fixture',revision:2,
    taskId:task.id,reason:'fixture'},actor,{now:started});
  const {runId,fence} = claimed.receipt;
  const admission = {projectId:localProjectId(task.project),taskId:task.id,runId,fence,actorId:actor.id,
    profile:'research-evidence-summary-v1',workId:'work-fixture',attemptId:'attempt-fixture',inputSha256:'a'.repeat(64),
    expiresAtMs:now+100,grantRevision:'exact-grant-1',approvalRef:'exact-fixture-approval',
    environment:'LLM-01',scope:'bounded approved input'};
  const terminal = {profile:admission.profile,workId:admission.workId,attemptId:admission.attemptId,
    taskId:task.id,runId,fence,startedAt:started,completedAt:now-1000,inputSha256:admission.inputSha256,
    resultDigest:'b'.repeat(64)};
  return {dir,dataPath,admission,terminal};
}

test('records a verified terminal once and reopens the existing ledger without marking accepted',async t=>{
  const {dir,dataPath,admission,terminal} = await setup(t);
  const assemble = ()=>createResearchEvidenceAdoption({
    dataPath,clock:()=>now,
    readAdmission:binding=>{
      assert.ok(Object.isFrozen(binding));
      assert.deepEqual(Object.keys(binding),['projectId','taskId','runId','fence','actorId']);
      return admission;
    },
    readResearchTerminal:workId=>{assert.equal(workId,terminal.workId);return terminal;}
  });
  const expected = {taskId:task.id,kind:'research-evidence-v1',state:'pending-verification'};
  assert.deepEqual(await assemble()(task.id),expected);
  const first = await loadData(dataPath);
  assert.equal(first.revision,4);
  assert.equal(first.workflow.items[0].state,'verification');
  assert.equal(first.tasks[0].status,'未確認');
  assert.equal(first.workflow.items[0].runs[0].review,undefined);
  assert.equal(first.workflow.commands.filter(c=>c.researchEvidenceDigest).length,1);
  const bytes = await readFile(dataPath);
  const backups = await readdir(join(dir,'backups'));
  assert.deepEqual(await assemble()(task.id),expected);
  assert.deepEqual(await readFile(dataPath),bytes);
  assert.deepEqual(await readdir(join(dir,'backups')),backups);

  const swapped = createResearchEvidenceAdoption({dataPath,clock:()=>now,readAdmission:()=>admission,
    readResearchTerminal:()=>({...terminal,resultDigest:'c'.repeat(64)})});
  await assert.rejects(swapped(task.id),{status:409,message:'research-terminal-mismatch'});
  assert.deepEqual(await readFile(dataPath),bytes);
});

test('unavailable admission, expiry, invalid result identity or an untrusted accepted flag never modifies ledger',async t=>{
  const {dir,dataPath,admission,terminal} = await setup(t);
  const initial = await readFile(dataPath);
  const backups = await readdir(join(dir,'backups'));
  for (const [label,overrides] of [
    ['no admission',{readAdmission:()=>null}],
    ['expired lease',{clock:()=>admission.expiresAtMs}],
    ['no terminal',{readResearchTerminal:()=>null}],
    ['cross task',{readResearchTerminal:()=>({...terminal,taskId:'another-task'})}],
    ['old run',{readResearchTerminal:()=>({...terminal,runId:'prior-run'})}],
    ['wrong work',{readResearchTerminal:()=>({...terminal,workId:'another-work'})}],
    ['wrong attempt',{readResearchTerminal:()=>({...terminal,attemptId:'wrong-attempt'})}],
    ['changed fence',{readResearchTerminal:()=>({...terminal,fence:terminal.fence+1})}],
    ['wrong input',{readResearchTerminal:()=>({...terminal,inputSha256:'c'.repeat(64)})}],
    ['invalid terminal digest',{readResearchTerminal:()=>({...terminal,resultDigest:'unknown'})}],
    ['future completion',{readResearchTerminal:()=>({...terminal,completedAt:now+1})}],
    ['caller acceptance',{readResearchTerminal:()=>({...terminal,accepted:true})}]
  ]) {
    const adopt = createResearchEvidenceAdoption({dataPath,clock:()=>now,readAdmission:()=>admission,
      readResearchTerminal:()=>terminal,...overrides});
    await assert.rejects(adopt(task.id),/research-terminal-/u,label);
    assert.deepEqual(await readFile(dataPath),initial,label);
    assert.deepEqual(await readdir(join(dir,'backups')),backups,label);
  }
});

test('grant lost or changed during queue read cannot bind a canonical result',async t=>{
  const {dataPath,admission,terminal} = await setup(t);
  for (const changed of [null,{...admission,grantRevision:'new-grant'}]) {
    let current = admission;
    const adopt = createResearchEvidenceAdoption({dataPath,clock:()=>now,readAdmission:()=>current,
      readResearchTerminal:()=>{current=changed;return terminal;}});
    await assert.rejects(adopt(task.id),{status:403});
  }
  assert.equal((await loadData(dataPath)).revision,3);
});

test('real canonical recovery and replacement claim do not transfer the old terminal or manufacture acceptance',async t=>{
  const {dataPath,admission,terminal} = await setup(t);
  let queueReads = 0;
  const adopt = createResearchEvidenceAdoption({dataPath,clock:()=>now,
    readAdmission:()=>admission,readResearchTerminal:()=>{queueReads++;return terminal;}});
  await adopt(task.id);
  await execute(dataPath,{operation:'reconcile',commandId:'reconcile-fixture',revision:4,taskId:task.id,
    reason:'fixture',proof:'fixture replacement approved',retry:true,nextAction:'fixture'},localHuman,{now:now+1});
  const replacement=await execute(dataPath,{operation:'claim',commandId:'new-claim-fixture',revision:5,
    taskId:task.id,reason:'fixture'},actor,{now:now+2});
  assert.equal(replacement.receipt.fence,admission.fence+1);
  const before=await readFile(dataPath);
  await assert.rejects(adopt(task.id),{status:403});
  assert.equal(queueReads,1);
  assert.deepEqual(await readFile(dataPath),before);
  const data=await loadData(dataPath);
  assert.equal(data.workflow.items[0].state,'claimed');
  assert.equal(data.workflow.items[0].runs.at(-1).result,null);
  assert.equal(data.workflow.commands.filter(c=>c.researchEvidenceDigest).length,1);
});

test('sealed computation, durable scoped SQLite terminal and canonical JSON adoption join through restart',async t=>{
  let queue,listener,services;
  const {dir,dataPath,admission:a} = await setup(t,async()=>{
    if(listener?.listening) await new Promise(resolve=>{listener.close(resolve);listener.closeAllConnections();});
    services?.stopOwnerSessions();
    queue?.close();
  });
  const bytes = Buffer.from('trial_id,value_milliunit\nfixture-a,8\nfixture-b,-4\n');
  const inputSha256 = createHash('sha256').update(bytes).digest('hex');
  const admission = {...a,inputSha256};
  const {projectId,workId,attemptId,expiresAtMs} = admission;
  const identity = {fingerprint:Array(32).fill('A5').join(':'),validFrom:started-1000,validTo:now+1000};
  const selector = {profile:a.profile,slot:'slot-a',measurementId:'measurement-a',unit:'newton',
    taskId:task.id,runId:a.runId,assignmentId:attemptId,fence:a.fence,inputSha256};
  let activeScope = {...selector,leaseExpiresAtMs:expiresAtMs};
  let nowMs = now-500;
  let approvedDigest;
  let snapshotReads=0;
  const resolveResearchScope = context => {
    if (context.workId!==workId || context.runnerId!=='runner-fixture' ||
        context.fingerprint!==identity.fingerprint || context.projectId!==projectId) return null;
    return {projectId,activeScope,resultDigest:approvedDigest,aggregateAllowed:true};
  };
  const go = existing=>openHub(join(dir,'runner.sqlite'),()=>nowMs,{existing,resolveResearchScope});
  queue=go(false);
  const invite=queue.invite('runner-fixture');
  queue.join(identity,invite.token);
  queue.approve('runner-fixture',identity.fingerprint);
  assert.deepEqual(queue.reserveResearch(identity,workId,projectId,selector),{workId,attemptId});
  assert.deepEqual(queue.claimResearch(identity,workId,attemptId),{workId,attemptId,state:'claimed'});
  assert.deepEqual(queue.startResearch(identity,workId,attemptId),{state:'start-recorded',startedAt:nowMs});
  const compute = createSealedResearchEvidenceDryRun({
    readCurrentScope:()=>({epoch:admission.grantRevision,scope:activeScope}),
    readBoundSnapshot:()=>{snapshotReads++;return bytes;},clock:()=>nowMs
  });
  const summary=await compute(selector);
  assert.equal(summary.state,'dry-run-summary');
  assert.equal(summary.aggregate.sumMilliunits,4);
  // Expected values come from the independently approved synthetic fixture,
  // not the proposed completed result or any caller-set accepted marker.
  const expectedRecord={unit:'newton',count:2,minimumMilliunits:-4,maximumMilliunits:8,sumMilliunits:4,
    meanMilliunits:{numerator:4,denominator:2}};
  approvedDigest=bindResearchAggregate(expectedRecord,'newton',inputSha256).resultDigest;
  const computed={unit:summary.sourceUnit,...summary.aggregate};
  const proposed=bindResearchAggregate(computed,selector.unit,inputSha256);
  assert.equal(proposed.resultDigest,approvedDigest);
  nowMs=now-100;
  const terminal=queue.resultResearch(identity,workId,attemptId,
    {state:'computed',inputSha256,resultDigest:proposed.resultDigest,record:computed});
  assert.equal(terminal.resultDigest,approvedDigest);

  queue.close(); queue=go(true);
  assert.throws(()=>queue.startResearch(identity,workId,attemptId),{status:409});
  let queueReads=0;
  const assemble=()=>createResearchEvidenceAdoption({dataPath,clock:()=>nowMs,
    readAdmission:()=>admission,
    readResearchTerminal:target=>{queueReads++;return queue.readResearchTerminal(identity,target,attemptId);}
  });
  let ownerCurrent=true, overrideAggregate;
  const previewOptions={
    dataPath,clock:()=>nowMs,readAdmission:()=>admission,
    authorizePreview:binding=>ownerCurrent && binding.taskId===task.id && binding.runId===a.runId,
    readResearchTerminal:target=>queue.readResearchTerminal(identity,target,attemptId),
    readResearchAggregate:target=>queue.readResearchAggregate(identity,target,attemptId)
  };
  const preview=options=>createResearchEvidencePreview({...previewOptions,...options})(task.id);
  const origin='https://owner.example.test',rpID='example.test',credentialId='fixture-passkey';
  const context={}, browser={};
  const {publicKey,privateKey}=generateKeyPairSync('ec',{namedCurve:'prime256v1'});
  const {x,y}=publicKey.export({format:'jwk'});
  const publicCose=Buffer.concat([Buffer.from('a5010203262001215820','hex'),Buffer.from(x,'base64url'),
    Buffer.from('225820','hex'),Buffer.from(y,'base64url')]);
  services=createProtectedOwnerServices({
    sessionConfiguration:{origin,rpID,issuer:'fixture-owner',credentialId,verifyIngress:value=>
      value===context?{origin,browser}:null,readOwnerCredential:()=>({id:credentialId,version:'v1',publicKey:publicCose,counter:1}),
    updateOwnerCounter:()=>true},
    resolveOwnerRequest:req=>ownerCurrent && req.headers['x-fixture-owner']==='yes'?
      {origin,context,sessionId:req.headers.cookie?.match(/^fixture=([A-Za-z0-9_-]+)$/u)?.[1]}:null,
    researchPreview:{
      async readTask(owner){
        if(owner.context!==context)return null;
        const data=await loadData(dataPath);
        const item=data.workflow?.items.find(entry=>entry.taskId===task.id);
        return {taskId:task.id,runId:item?.runs.at(-1)?.id};
      },
      async readAggregate(id,owner){
        const result=await createResearchEvidencePreview({...previewOptions,authorizePreview:binding=>
          owner.context===context && previewOptions.authorizePreview(binding)})(id);
        return result && overrideAggregate ? {...result,aggregate:overrideAggregate} : result;
      },
    },
  });
  listener=createServer(services.ownerResearchPreview);
  await once(listener.listen(0,'127.0.0.1'),'listening');
  const url='http://127.0.0.1:'+listener.address().port+'/fixture-only/research-preview';
  const challenge=services.beginOwnerSession(context);
  const clientData=Buffer.from(JSON.stringify({type:'webauthn.get',challenge:challenge.options.challenge,origin}));
  const authenticatorData=Buffer.concat([createHash('sha256').update(rpID).digest(),Buffer.from([5,0,0,0,2])]);
  const suffix=createHash('sha256').update(clientData).digest();
  const session=await services.finishOwnerSession(context,{browserBinding:challenge.browserBinding,response:{
    id:credentialId,rawId:credentialId,type:'public-key',clientExtensionResults:{},response:{
      clientDataJSON:clientData.toString('base64url'),authenticatorData:authenticatorData.toString('base64url'),
      signature:sign('sha256',Buffer.concat([authenticatorData,suffix]),privateKey).toString('base64url')}}});
  assert.ok(session);
  const readPage=()=>fetch(url,{headers:{'x-fixture-owner':'yes',cookie:'fixture='+session}});
  assert.equal((await fetch(url)).status,403);
  assert.equal((await readPage()).status,204);
  assert.equal((await fetch(url+'?taskId=other-fixture',{headers:{'x-fixture-owner':'yes',cookie:'fixture='+session}})).status,403);
  assert.equal((await fetch(url,{method:'POST',headers:{'x-fixture-owner':'yes',cookie:'fixture='+session}})).status,405);
  const preAdoption=await readFile(dataPath);
  assert.equal(await preview(),null);
  assert.deepEqual(await readFile(dataPath),preAdoption);
  const first=await assemble()(task.id);
  assert.deepEqual(first,{taskId:task.id,kind:'research-evidence-v1',state:'pending-verification'});
  const saved=await readFile(dataPath);
  queue.close(); queue=go(true);
  assert.deepEqual(await assemble()(task.id),first);
  const displayed=await readPage();
  assert.equal(displayed.status,200);
  assert.equal(displayed.headers.get('cache-control'),'no-store');
  const rendered=await displayed.json();
  const {sumMilliunits:omitted,...coarse}=expectedRecord;
  assert.deepEqual(rendered,{taskId:task.id,kind:'research-evidence-v1',state:'pending-verification',aggregate:coarse});
  assert.doesNotMatch(JSON.stringify(rendered),/fixture-a|fixture-b|resultDigest|measurement-a|inputSha256|fingerprint|runId/u);
  for(const invalid of [
    {unit:'newton',count:1,minimumMilliunits:1,maximumMilliunits:1,sumMilliunits:999,
      meanMilliunits:{numerator:999,denominator:1}},
    {unit:'newton',count:257,minimumMilliunits:1,maximumMilliunits:1,sumMilliunits:257,
      meanMilliunits:{numerator:257,denominator:257}},
  ]) {
    overrideAggregate=invalid;
    const bad=await readPage();
    assert.equal(bad.status,204);
    assert.equal(await bad.text(),'');
  }
  overrideAggregate=undefined;
  const readback=await preview();
  assert.deepEqual(readback,{...first,runId:a.runId,aggregate:expectedRecord});
  assert.deepEqual(Object.keys(readback).sort(),['aggregate','kind','runId','state','taskId']);
  assert.doesNotMatch(JSON.stringify(readback),/fixture-a|fixture-b|resultDigest|measurement-a|inputSha256|fingerprint/u);
  assert.equal(await preview({readResearchAggregate:target=>{
    ownerCurrent=false;
    return queue.readResearchAggregate(identity,target,attemptId);
  }}),null);
  ownerCurrent=true;
  assert.equal(await preview({readResearchAggregate:target=>{
    const got=queue.readResearchAggregate(identity,target,attemptId);
    return {...got,resultDigest:'f'.repeat(64)};
  }}),null);
  assert.deepEqual(await readFile(dataPath),saved);
  assert.equal(snapshotReads,1);
  assert.equal((await loadData(dataPath)).workflow.commands.filter(c=>c.researchEvidenceDigest).length,1);

  await execute(dataPath,{operation:'reconcile',commandId:'joined-reconcile',revision:4,taskId:task.id,
    reason:'fixture',proof:'replacement fixture',retry:true,nextAction:'fixture'},localHuman,{now:nowMs+1});
  const replacement=await execute(dataPath,{operation:'claim',commandId:'joined-reclaim',revision:5,taskId:task.id,
    reason:'fixture'},actor,{now:nowMs+2});
  nowMs+=3;
  activeScope={...activeScope,runId:replacement.receipt.runId,fence:replacement.receipt.fence};
  const newBytes=await readFile(dataPath);
  await assert.rejects(assemble()(task.id),{status:403});
  assert.equal(queueReads,2);
  assert.throws(()=>queue.readResearchTerminal(identity,workId,attemptId),{status:403});
  assert.equal(await preview(),null);
  const stalePage=await readPage();
  assert.equal(stalePage.status,204);
  assert.equal(await stalePage.text(),'');
  ownerCurrent=false;
  assert.equal((await readPage()).status,403);
  assert.deepEqual(await readFile(dataPath),newBytes);
  assert.equal((await loadData(dataPath)).workflow.items[0].runs.at(-1).result,null);
});
