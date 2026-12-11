import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
  summarizeResearchEvidenceDryRun as run, matchResearchEvidenceScope as match, RESEARCH_EVIDENCE_SUMMARY_PROFILE as profile
} from './research-evidence-summary.mjs';

function fixture(text = 'trial_id,value_milliunit\nprivate-a,-10\nprivate-b,0\nprivate-c,20\n') {
  const bytes = typeof text === 'string' ? new TextEncoder().encode(text) : text;
  const inputSha256 = createHash('sha256').update(bytes).digest('hex');
  const request = {profile,slot:'fixture-slot-a',measurementId:'private-measurement',unit:'synthetic-unit',taskId:'task-a',runId:'run-a',assignmentId:'attempt-a',fence:7,inputSha256};
  return {bytes,request,scope:{...request,leaseExpiresAtMs:100}};
}
test('exact authorized named slot returns only deterministic arithmetic, no IDs or content', () => {
  const {bytes,request,scope} = fixture();
  const summary = run(request,scope,bytes,99);
  assert.deepEqual(summary,{
    state:'dry-run-summary',schema:'declared-trial-aggregate-v1',sourceUnit:'synthetic-unit',inputSha256:request.inputSha256,
    aggregate:{count:3,minimumMilliunits:-10,maximumMilliunits:20,sumMilliunits:10,
      meanMilliunits:{numerator:10,denominator:3}}
  });
  assert.doesNotMatch(JSON.stringify(summary),/private|task-a|run-a|attempt-a/u);
  assert.ok(Object.isFrozen(summary.aggregate.meanMilliunits));
});
test('missing scope and exact task, attempt, slot, digest, fence and expiry mismatches fail closed', () => {
  const {bytes,request,scope} = fixture();
  for (const wrong of [
    undefined, {...scope,slot:'other'}, {...scope,measurementId:'other'}, {...scope,unit:'second'}, {...scope,taskId:'task-b'}, {...scope,runId:'run-b'},
    {...scope,assignmentId:'attempt-b'}, {...scope,fence:8}, {...scope,inputSha256:'a'.repeat(64)},
    {...scope,leaseExpiresAtMs:99}, {...scope,extra:'cannot-authorize'}
  ]) assert.deepEqual(run(request,wrong,bytes,99),{state:'not-authorized'});
  assert.deepEqual(run(request,scope,bytes,100),{state:'not-authorized'});
  assert.deepEqual(run({...request,path:'anything.csv'},scope,bytes,98),{state:'not-authorized'});
  assert.deepEqual(run(request,scope,new Uint8Array([5]),98),{state:'invalid-evidence'});
});
test('ambiguous and oversized inputs fail without returning input or labels', () => {
  for (const text of [
    'trial_id,value_milliunit\na,1\na,2\n','trial_id,value_milliunit\na,-0\n',
    'trial_id,value_milliunit\na,01\n','trial_id,value_milliunit\na,1.0\n',
    'trial_id,value_milliunit\na,1000000001\n','trial_id,value_milliunit\n',
    'trial_id,value_milliunit\na,1\r\n','trial_id,value_milliunit\na,1',
    'trial_id,value_milliunit\nprivate/title,7\n','trial_id,value_milliunit\n'+
      Array.from({length:257},(_,i)=>'t'+i+',1\n').join(''),new Uint8Array([0xff]),
    new Uint8Array(16_385)
  ]) {
    const {bytes,request,scope}=fixture(text);
    assert.deepEqual(run(request,scope,bytes,99),{state:'invalid-evidence'});
  }
});

test('different task slots can declare distinct approved units without conversion or title exposure', () => {
  const {bytes,request,scope} = fixture();
  const other = {...request,slot:'fixture-slot-b',taskId:'task-b',unit:'newton'};
  const otherScope = {...scope,...other};
  const summary = run(other,otherScope,bytes,90);
  assert.equal(summary.sourceUnit,'newton');
  assert.deepEqual(summary.aggregate,run(request,scope,bytes,90).aggregate);
  assert.doesNotMatch(JSON.stringify(summary),/fixture-slot-b|private-measurement|task-b/u);
  const bad = {...other,unit:'arbitrary unreviewed units'};
  assert.deepEqual(run(bad,{...otherScope,...bad},bytes,90),{state:'not-authorized'});
});

test('adapter pre-read can consume only a frozen matched selector, not a receipt or authority', () => {
  const {request,scope}=fixture();
  const exact = match(request,scope,99);
  assert.ok(Object.isFrozen(exact));
  assert.deepEqual(exact,request);
  assert.equal(Object.hasOwn(exact,'leaseExpiresAtMs'),false);
  assert.equal(match(request,scope,100),null);
  assert.equal(match({...request,slot:'other'},scope,99),null);
});
