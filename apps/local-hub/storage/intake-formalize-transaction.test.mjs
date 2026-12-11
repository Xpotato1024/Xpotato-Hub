import assert from 'node:assert/strict';
import { mkdtemp, readFile, realpath, rm } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { once } from 'node:events';
import { createServer } from '../server.mjs';
import { tmpdir } from 'node:os';
import test from 'node:test';
import { createIntakeFormalizePlanner } from '../domain/intake-formalize-plan.mjs';
import {createDispatcher} from '../mcp/server.mjs';
import {createSession} from '../mcp/stdio-readonly-session.mjs';
import { openIntakeStore, openPrivateIntakeReservationStore } from '../intake-store.mjs';
import { execute, loadData, localProjectId, mutate, patchTask, writeData, writeFormalIntakeTask } from './store.mjs';

test('formalization persists one task and receipt without dispatch, and retry returns the same receipt', async () => {
  const parent = await realpath(tmpdir());
  const dir = await mkdtemp(join(parent,'hub-intake-cas-'));
  const path = join(dir,'ledger.json');
  const at = new Date().toISOString();
  const projection = {project:'Test research',title:'Compare conditions',owner:'QA',nextAction:'Measure hold window'};
  const epoch = {ledgerId:'test-ledger',restoreEpoch:'epoch-0'};
  const proof = Symbol('approved exact fixture');
  const intakePath = join(dir,'intake.sqlite');
  let continuity = true;
  const continuityProof = Symbol('fixture continuity lease');
  const chosenCandidate = {actorId:'fixture-owner',scopeId:'fixture-scope'};
  const data = {schemaVersion:1,revision:1,seededAt:at,updatedAt:at,
    sourceNote:'Synthetic',sourceThread:null,tasks:[],history:[]};
  try{
    await writeData(path,data);
    const intake = openIntakeStore(intakePath);
    let candidate;
    try {
      candidate=intake.capture({...chosenCandidate,commandId:'capture-fixture',kind:'self-note',
        text:'Private synthetic source text',sourceRef:null}).candidate;
      intake.prepareSelfNote({...chosenCandidate,candidateId:candidate.candidateId,expectedVersion:0},JSON.stringify(projection));
    } finally { intake.close(); }
    const accepted = {...chosenCandidate,candidateId:candidate.candidateId};
    let leaseHeld=false;
    const reservations=openPrivateIntakeReservationStore(intakePath,{
      acquireContinuity: credential => credential===continuityProof && continuity ? {
        state:'healthy',...epoch,release(){leaseHeld=false;},
      } : null,
      verifyLocalOwner: (credential,binding) => leaseHeld && credential===proof &&
        binding.candidateId===candidate.candidateId && binding.frozenRevision===1,
    },{create:false});
    let reservation;
    try {
      const draft=reservations.readDraft(accepted);
      assert.deepEqual(draft.projection.preview,projection);
      leaseHeld=true;
      reservation=reservations.reserve({...accepted,...epoch,expectedVersion:draft.projection.version,
        projectionDigest:draft.projectionDigest,challenge:'a'.repeat(64),ownerProof:proof,continuityProof});
    } finally {reservations.close();}
    const plan=createIntakeFormalizePlanner({verifyLocalConfirmation:(credential,binding)=>
      credential===proof && binding.commandId===reservation.binding.commandId})({
      proof, target:{...epoch,state:'resolved'}, reservation, fence:{...epoch,state:'healthy'},
      ledger:{...epoch,revision:1,task:null,receipt:null}, expectedLedgerRevision:1,
      frozen:{revision:reservation.binding.frozenRevision,projectionDigest:reservation.binding.projectionDigest,
        taskId:reservation.binding.taskId,commandId:reservation.binding.commandId},
    });
    await assert.rejects(writeFormalIntakeTask(path,{plan:structuredClone(plan),projection,recheck:()=>true}),/proof-required/);
    await assert.rejects(writeFormalIntakeTask(path,{plan,projection,recheck:()=>false}),/continuity-not-verified/);
    const saved=await writeFormalIntakeTask(path,{plan,projection,recheck:()=>continuity});
    const before=await readFile(path,'utf8');
    assert.doesNotMatch(before,/Private synthetic source text/);
    assert.equal(before.includes(candidate.candidateId),false);
    const replay=await writeFormalIntakeTask(path,{plan,projection,recheck:()=>continuity});
    assert.equal(replay.replay,true);
    assert.deepEqual(replay.receipt,saved.receipt);
    assert.equal(await readFile(path,'utf8'),before);
    continuity=false;
    await assert.rejects(writeFormalIntakeTask(path,{plan,projection,recheck:()=>continuity}),/continuity-not-verified/);
    const latest=await loadData(path);
    assert.equal(latest.revision,2);
    assert.equal(latest.tasks.length,1);
    assert.equal(latest.workflow.commands.length,1);
    assert.equal(latest.workflow.items.length,0);
    assert.equal(latest.history.length,1);
    await assert.rejects(mutate(path,{revision:2,task:latest.tasks[0],reason:'reserved',commandId:plan.receipt.commandId}),/intake専用/);
    await assert.rejects(writeFormalIntakeTask(path,{plan,projection:{...projection,owner:'different'},recheck:()=>true}),/binding-invalid/);
    const taskId=latest.tasks[0].id;
    const receive=createSession({dispatch:createDispatcher({dataPath:path}),taskIds:[taskId],agentId:'fixture-worker'});
    let requestId=0;
    const request=(method,params)=>receive({jsonrpc:'2.0',id:++requestId,method,params});
    await request('initialize',{protocolVersion:'2025-11-25',clientInfo:{name:'fixture',version:'1'},capabilities:{}});
    await receive({jsonrpc:'2.0',method:'notifications/initialized'});
    const call=(name,args)=>request('tools/call',{name,arguments:args});
    const command=(revision,commandId)=>({revision,commandId,taskId,reason:'synthetic scoped test'});
    const beforePermission=await call('hub_execution_claim',command(2,'fixture-too-early'));
    assert.equal(beforePermission.result.isError,true);
    await execute(path,{...command(2,'fixture-owner-register'),operation:'register',environment:'local-future',
      authorizedKinds:['agent'],scope:'Read one synthetic fixture',approvalRef:'test-owner-fixture',
      executionApproved:true,nextAction:'Review sample'});
    const claimArgs=command(3,'fixture-agent-claim');
    const claimed=(await call('hub_execution_claim',claimArgs)).result.structuredContent;
    const retry=(await call('hub_execution_claim',claimArgs)).result.structuredContent;
    assert.equal(retry.runId,claimed.runId);
    const resultArgs={...command(claimed.revision,'fixture-result'),runId:claimed.runId,fence:claimed.fence,
      outcome:'success',summary:'Fixture inspected',nextAction:'Review synthetic evidence'};
    const result=await call('hub_execution_result',resultArgs);
    assert.equal(result.result.isError,false);
    const after=await loadData(path);
    assert.equal(after.workflow.items[0].runs.length,1);
    assert.equal(after.workflow.items[0].runs[0].result.summary,'Fixture inspected');
    assert.equal(after.workflow.items[0].state,'verification');

    // Exercise the usual Hub routes on the same ledger, not a parallel task store.
    const server = createServer(path);
    try {
      server.listen(0, '127.0.0.1');
      await once(server, 'listening');
      const base = `http://127.0.0.1:${server.address().port}`;
      const listing = await fetch(`${base}/project/ui-source.json`);
      assert.equal(listing.status, 200);
      assert.equal(listing.headers.get('X-Hub-Local-Task-History'), 'available');
      const catalog = await listing.json();
      assert.equal(catalog.source, 'local');
      assert.ok(JSON.stringify(catalog.catalog).includes(taskId));
      assert.ok(JSON.stringify(catalog.catalog).includes(projection.title));
      const url = `${base}/api/tasks?id=${encodeURIComponent(taskId)}`;
      const detail = await (await fetch(url)).json();
      assert.equal(detail.task.id, saved.receipt.taskId);
      const reason = 'Review the research next step';
      const response = await fetch(url, {
        method: 'PATCH', headers: { origin: base, 'content-type': 'application/json' },
        body: JSON.stringify({ revision: detail.revision,
          changes: { status: detail.task.status, owner: 'QA lead', nextAction: 'Review measures' }, reason }),
      });
      assert.equal(response.status, 405);
      assert.equal(response.headers.get('allow'), 'GET, HEAD');
      assert.equal((await (await fetch(url)).json()).revision, detail.revision);
      // Exercise the existing local storage primitive without pretending an
      // HTTP origin is the owner. No authorized HTTP editor exists yet.
      await patchTask(path,taskId,{revision:detail.revision,
        changes:{status:detail.task.status,owner:'QA lead',nextAction:'Review measures'},reason});
      const changed = await (await fetch(url)).json();
      assert.equal(changed.task.owner, 'QA lead');
      assert.equal(changed.task.nextAction, 'Review measures');
      const history = await fetch(`${url}&historyProject=${localProjectId(projection.project)}`);
      assert.equal(history.status, 200);
      const page = await history.json();
      assert.ok(JSON.stringify(page).includes(reason));
      assert.equal((await fetch(`${url}&historyProject=${localProjectId('Unrelated')}`)).status, 404);
      assert.equal((await loadData(path)).workflow.commands.filter(row => row.formalization).length, 1);
    } finally {
      await new Promise((resolve, reject) => server.close(err => err ? reject(err) : resolve()));
    }

  }finally{
    assert.equal(dirname(await realpath(dir)),parent);
    await rm(dir,{recursive:true,force:true});
  }
});
