import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { createSealedResearchEvidenceDryRun } from './research-evidence-dry-run.mjs';

function fixture() {
  const bytes = Buffer.from('trial_id,value_milliunit\nprivate-row,5\n');
  const request = {profile:'research-evidence-summary-v1',slot:'one',measurementId:'m1',unit:'newton',
    taskId:'task-1',runId:'run-1',assignmentId:'attempt-1',fence:4,
    inputSha256:createHash('sha256').update(bytes).digest('hex')};
  const record = {epoch:'issued-a',scope:{...request,leaseExpiresAtMs:120}};
  return {bytes,request,record};
}

test('sealed port reads a matched fixed snapshot through an independent current scope, not from the caller', async () => {
  const {bytes,request,record} = fixture();
  const calls = [];
  const run = createSealedResearchEvidenceDryRun({
    readCurrentScope:()=>{ calls.push('scope'); return record; },
    readBoundSnapshot:(safe,epoch)=>{
      calls.push('snapshot');
      assert.ok(Object.isFrozen(safe));
      assert.deepEqual(safe,request);
      assert.equal(epoch,record.epoch);
      return bytes;
    },
    clock:()=>100
  });
  const result = await run(request);
  assert.equal(result.state,'dry-run-summary');
  assert.equal(result.aggregate.count,1);
  assert.doesNotMatch(JSON.stringify(result), /private-row|attempt-1|run-1|issued-a/u);
  assert.deepEqual(calls,['scope','snapshot','scope']);
});

test('missing or unmatching leases and unapproved request fields do not request a snapshot', async () => {
  const {request,record} = fixture();
  let reads = 0;
  const readBoundSnapshot = ()=>{ reads++; };
  for (const [candidate, current] of [
    [request,null],[request,{...record,epoch:''}],
    [request,{...record,scope:{...record.scope,fence:request.fence+1}}],
    [{...request,path:'not-an-approved-field'},record]
  ]) {
    const run = createSealedResearchEvidenceDryRun({readCurrentScope:()=>current,readBoundSnapshot,clock:()=>100});
    assert.deepEqual(await run(candidate),{state:'not-authorized'});
  }
  assert.equal(reads,0);
});

test('expiry, revocation, lease reissue or cancellation during snapshot never releases a summary', async () => {
  const {bytes,request,record} = fixture();
  for (const situation of ['expiry','revocation','reissue','expiry-change','aborted']) {
    let now = 100;
    let current = record;
    const controller = new AbortController();
    const run = createSealedResearchEvidenceDryRun({
      readCurrentScope:()=>current,
      readBoundSnapshot:async ()=>{
        if (situation==='expiry') now = 120;
        if (situation==='revocation') current = null;
        if (situation==='reissue') current = {...record,epoch:'issued-b'};
        if (situation==='expiry-change') current = {...record,scope:{...record.scope,leaseExpiresAtMs:150}};
        if (situation==='aborted') controller.abort();
        return bytes;
      },
      clock:()=>now
    });
    assert.deepEqual(await run(request,controller.signal),{state:'not-authorized'},situation);
  }
});

test('wrong bytes and host read failures cannot disclose a summary or internal errors', async () => {
  const {request,record} = fixture();
  const run = createSealedResearchEvidenceDryRun({
    readCurrentScope:()=>record,readBoundSnapshot:()=>Buffer.from('wrong-input'),clock:()=>100
  });
  assert.deepEqual(await run(request),{state:'invalid-evidence'});
  const failed = createSealedResearchEvidenceDryRun({
    readCurrentScope:()=>record,readBoundSnapshot:()=>{throw new Error('private error');},clock:()=>100
  });
  assert.deepEqual(await failed(request),{state:'not-authorized'});
});
