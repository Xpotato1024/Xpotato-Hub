import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openHub } from './storage.mjs';
import { sumBrief } from './protocol.mjs';
import { RESEARCH_EVIDENCE_SUMMARY_PROFILE as profile, bindResearchAggregate } from '../../packages/hub-contracts/research-evidence-summary.mjs';

const workId = 'research-work-a';
const projectId = 'hub-project-' + 'a'.repeat(64);
const selector = {profile,slot:'slot-a',measurementId:'fixture-measurement',unit:'synthetic-unit',
  taskId:'task-a',runId:'run-a',assignmentId:'attempt-a',fence:7,inputSha256:'c'.repeat(64)};
const terminal = {state:'computed',inputSha256:selector.inputSha256,resultDigest:'d'.repeat(64)};
const ID = {fingerprint:Array(32).fill('AA').join(':'),validFrom:1,validTo:5000};
const OTHER = {...ID,fingerprint:Array(32).fill('BB').join(':')};
const statuses = status => error => error.status === status;
function make(t) {
  const dir = mkdtempSync(join(tmpdir(),'hub-research-queue-'));
  const path = join(dir,'queue.sqlite');
  let now = 100, allowed = true, current = null, provenDigest = terminal.resultDigest, aggregateAllowed = false;
  const proof = ({workId:id,runnerId,fingerprint,projectId:project}) =>
    !allowed || id !== workId || runnerId !== 'runner-a' || fingerprint !== ID.fingerprint || project !== projectId ? null
      : {projectId,resultDigest:provenDigest,aggregateAllowed,activeScope:{...(current ?? selector),leaseExpiresAtMs:150}};
  const go = (options={})=>openHub(path,()=>now,options);
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  return {go,opts:{resolveResearchScope:proof},setNow:v=>{now=v;},setAllowed:v=>{allowed=v;},
    setCurrent:v=>{current=v;},setDigest:v=>{provenDigest=v;},setAggregate:v=>{aggregateAllowed=v;}};
}
function enroll(hub,runner,identity) {
  const inv = hub.invite(runner);
  hub.join(identity,inv.token);
  hub.approve(runner,identity.fingerprint);
}
test('exact active source reserves one shared row; generic and wrong active peer cannot touch it',t=>{
  const {go,opts,setCurrent} = make(t);
  const hub = go(opts);
  try {
    enroll(hub,'runner-a',ID); enroll(hub,'runner-b',OTHER);
    assert.throws(()=>hub.reserveResearch(ID,workId,projectId,{...selector,slot:'wrong'}),statuses(403));
    assert.deepEqual(hub.reserveResearch(ID,workId,projectId,selector),{workId,attemptId:'attempt-a'});
    assert.deepEqual(hub.reserveResearch(ID,workId,projectId,selector),{workId,attemptId:'attempt-a'});
    assert.equal(hub.claim(ID),null);
    assert.throws(()=>hub.start(ID,workId,'attempt-a'),statuses(403));
    assert.throws(()=>hub.result(ID,workId,'attempt-a',terminal),statuses(403));
    assert.throws(()=>hub.reconcile('runner-a',workId,'attempt-a','not-started-confirmed','fixture'),statuses(403));
    assert.throws(()=>hub.claimResearch(OTHER,workId,'attempt-a'),statuses(404));
    assert.deepEqual(hub.inspect().tasks,[]);
    setCurrent({...selector,fence:8});
    assert.throws(()=>hub.claimResearch(ID,workId,'attempt-a'),statuses(403));
    setCurrent(null);
    assert.deepEqual(hub.claimResearch(ID,workId,'attempt-a'),{workId,attemptId:'attempt-a',state:'claimed'});
    assert.deepEqual(hub.claimResearch(ID,workId,'attempt-a'),{workId,attemptId:'attempt-a',state:'claimed'});
  } finally { hub.close(); }
});
test('restart never authorizes a second start, exact terminal is idempotent without re-running',t=>{
  const {go,opts,setNow,setAllowed,setDigest} = make(t);
  let hub=go(opts);
  try {
    enroll(hub,'runner-a',ID);
    hub.reserveResearch(ID,workId,projectId,selector);
    assert.equal(hub.readResearchTerminal(ID,workId,'attempt-a'),null);
    assert.throws(()=>hub.resultResearch(ID,workId,'attempt-a',terminal),statuses(409));
    hub.claimResearch(ID,workId,'attempt-a');
    assert.deepEqual(hub.startResearch(ID,workId,'attempt-a'),{state:'start-recorded',startedAt:100});
    hub.close(); hub=go({...opts,existing:true});
    setNow(105);
    assert.deepEqual(hub.startResearch(ID,workId,'attempt-a'),{state:'start-already-recorded',startedAt:100});
    assert.throws(()=>hub.resultResearch(ID,workId,'attempt-a',{...terminal,accepted:true}),statuses(400));
    setAllowed(false);
    assert.throws(()=>hub.resultResearch(ID,workId,'attempt-a',terminal),statuses(403));
    setAllowed(true);
    setDigest(undefined);
    assert.throws(()=>hub.resultResearch(ID,workId,'attempt-a',terminal),statuses(403));
    setDigest(terminal.resultDigest);
    const receipt=hub.resultResearch(ID,workId,'attempt-a',terminal);
    assert.deepEqual(receipt,{
      profile,workId,attemptId:'attempt-a',taskId:'task-a',runId:'run-a',fence:7,
      startedAt:100,completedAt:105,inputSha256:terminal.inputSha256,resultDigest:terminal.resultDigest
    });
    hub.close(); hub=go({...opts,existing:true});
    setNow(149);
    assert.deepEqual(hub.resultResearch(ID,workId,'attempt-a',terminal),receipt);
    assert.deepEqual(hub.readResearchTerminal(ID,workId,'attempt-a'),receipt);
    assert.throws(()=>hub.resultResearch(ID,workId,'attempt-a',{...terminal,resultDigest:'e'.repeat(64)}),statuses(409));
    setNow(150);
    assert.throws(()=>hub.readResearchTerminal(ID,workId,'attempt-a'),statuses(403));
    assert.throws(()=>hub.resultResearch(ID,workId,'attempt-a',terminal),statuses(403));
    hub.close(); hub=go({existing:true});
    assert.equal(hub.readResearchTerminal,undefined);
    assert.equal(hub.reserveResearch,undefined);
    assert.deepEqual(hub.inspect().tasks,[]);
  } finally { hub.close(); }
});

test('aggregate-only result is retained with the same receipt, but never read without separately current scope',t=>{
  const {go,opts,setNow,setDigest,setAggregate} = make(t);
  const aggregate={unit:'synthetic-unit',count:3,minimumMilliunits:-10,maximumMilliunits:20,
    sumMilliunits:10,meanMilliunits:{numerator:10,denominator:3}};
  const calculated=bindResearchAggregate(aggregate,selector.unit,selector.inputSha256);
  const payload={...terminal,resultDigest:calculated.resultDigest,record:aggregate};
  let hub=go(opts);
  try {
    enroll(hub,'runner-a',ID);
    hub.reserveResearch(ID,workId,projectId,selector);
    hub.claimResearch(ID,workId,'attempt-a');
    hub.startResearch(ID,workId,'attempt-a');
    setDigest(calculated.resultDigest);
    assert.throws(()=>hub.resultResearch(ID,workId,'attempt-a',payload),statuses(403));
    assert.throws(()=>hub.readResearchAggregate(ID,workId,'attempt-a'),statuses(403));
    setAggregate(true);
    assert.equal(hub.readResearchAggregate(ID,workId,'attempt-a'),null);
    for (const bad of [
      {...aggregate,rawRows:['private']},{...aggregate,unit:'second'},
      {...aggregate,meanMilliunits:{numerator:10,denominator:2}},
      {...aggregate,minimumMilliunits:0,sumMilliunits:0,meanMilliunits:{numerator:0,denominator:3}}
    ]) assert.throws(()=>hub.resultResearch(ID,workId,'attempt-a',{...payload,record:bad}),statuses(400));
    assert.equal(hub.readResearchTerminal(ID,workId,'attempt-a'),null);
    const receipt=hub.resultResearch(ID,workId,'attempt-a',payload);
    assert.equal(Object.hasOwn(receipt,'aggregate'),false);
    hub.close(); hub=go({...opts,existing:true});
    assert.deepEqual(hub.readResearchAggregate(ID,workId,'attempt-a'),calculated);
    assert.deepEqual(hub.resultResearch(ID,workId,'attempt-a',payload),receipt);
    assert.deepEqual(hub.inspect().tasks,[]);
    setAggregate(false);
    assert.throws(()=>hub.readResearchAggregate(ID,workId,'attempt-a'),statuses(403));
    assert.deepEqual(hub.readResearchTerminal(ID,workId,'attempt-a'),receipt);
    setAggregate(true); setNow(150);
    assert.throws(()=>hub.readResearchAggregate(ID,workId,'attempt-a'),statuses(403));
  } finally { hub.close(); }
});

test('expired unstarted research no longer holds ordinary capacity, and never runs after reopen',t=>{
  const {go,opts,setNow} = make(t);
  let hub=go(opts);
  try {
    enroll(hub,'runner-a',ID);
    enroll(hub,'runner-b',OTHER);
    hub.reserveResearch(ID,workId,projectId,selector);
    assert.throws(()=>hub.claimResearch(OTHER,workId,'attempt-a'),statuses(404));
    assert.throws(()=>hub.claimResearch({...ID,validTo:100},workId,'attempt-a'),statuses(403));
    hub.claimResearch(ID,workId,'attempt-a');
    assert.throws(()=>hub.dispatch('runner-a','fixture-ordinary',sumBrief('1, 2')),statuses(409));
    hub.close(); hub=go({existing:true});
    setNow(150);
    assert.deepEqual(hub.dispatch('runner-a','fixture-ordinary',sumBrief('1, 2')),
      {runner:'runner-a',workId:'fixture-ordinary'});
    assert.equal(hub.claim(ID).workId,'fixture-ordinary');
    hub.close(); hub=go({...opts,existing:true});
    assert.throws(()=>hub.startResearch(ID,workId,'attempt-a'),statuses(403));
    assert.throws(()=>hub.resultResearch(ID,workId,'attempt-a',terminal),statuses(403));
  } finally { hub.close(); }
});
test('expired research with durable start is still held for reconciliation',t=>{
  const {go,opts,setNow} = make(t);
  const hub=go(opts);
  try {
    enroll(hub,'runner-a',ID);
    hub.reserveResearch(ID,workId,projectId,selector);
    hub.claimResearch(ID,workId,'attempt-a');
    hub.startResearch(ID,workId,'attempt-a');
    setNow(150);
    assert.throws(()=>hub.dispatch('runner-a','fixture-ordinary',sumBrief('1, 2')),statuses(409));
    assert.throws(()=>hub.resultResearch(ID,workId,'attempt-a',terminal),statuses(403));
  } finally { hub.close(); }
});
