import assert from 'node:assert/strict';
import test from 'node:test';
import {createAssignmentSnapshotReader} from './assignment-snapshot.mjs';

function fixture() {
  let now = 10;
  const rows = [[], [{id:'a', projectId:'p', dependencyIds:['hidden'], evaluation:{revision:'v1'}}], []];
  const handles = rows.map(value => ({projectId:'p', revision:1, validUntilMs:100, current:async () => true, value}));
  const reader = createAssignmentSnapshotReader({projectId:'p', clock:() => now,
    readRoster:async () => handles[0], readPlan:async () => handles[1], readObservation:async () => handles[2]});
  return {reader, handles, rows, setNow:value => { now = value; }, request:{projectId:'p', revision:1, taskIds:['a']}};
}

test('returns an immutable selected snapshot and revalidates all sources', async () => {
  const f = fixture();
  const snapshot = await f.reader(f.request);
  assert.deepEqual(snapshot.tasks[0].dependencyIds, ['hidden']);
  assert.equal(await snapshot.revalidate(), true);
  assert.equal(Object.isFrozen(snapshot.tasks[0].evaluation), true);
  f.rows[1][0].evaluation.revision = 'changed';
  assert.equal(snapshot.tasks[0].evaluation.revision, 'v1');
  f.handles[0].current = async () => false;
  assert.equal(await snapshot.revalidate(), false);
});

test('rejects missing, extra, duplicate, foreign and malformed selected rows', async () => {
  for (const rows of [[], [{id:'a',projectId:'p',dependencyIds:[]},{id:'b',projectId:'p',dependencyIds:[]}],
    [{id:'a',projectId:'other',dependencyIds:[]}], [{id:'a',projectId:'p',dependencyIds:null}]]) {
    const f = fixture(); f.handles[1].value = rows;
    await assert.rejects(f.reader(f.request));
  }
  const f = fixture();
  await assert.rejects(f.reader({...f.request, taskIds:['a','a']}));
});

test('rejects source evidence that JSON serialization would silently change', async () => {
  for (const [index, value] of [
    [0, [{id:'actor', unexpected:undefined}]],
    [1, [{id:'a', projectId:'p', dependencyIds:[], extra:undefined}]],
    [2, [{id:'actor', projectId:'p', heartbeatMs:NaN}]],
  ]) {
    const f = fixture(); f.handles[index].value = value;
    await assert.rejects(f.reader(f.request), /Assignment snapshot unavailable/);
  }
});

test('fails closed when a source expires, changes revision, or is revoked', async () => {
  for (const mutate of [f => f.setNow(100), f => {f.handles[1].revision = 2;},
    f => {f.handles[2].current = async () => false;}]) {
    const f = fixture(); mutate(f); await assert.rejects(f.reader(f.request));
  }
});

test('detects revocation while a later reader is suspended', async () => {
  const f = fixture();
  let resume, started;
  const suspended = new Promise(resolve => { resume = resolve; });
  const entered = new Promise(resolve => { started = resolve; });
  const reader = createAssignmentSnapshotReader({projectId:'p', clock:() => 10,
    readRoster:async () => f.handles[0], readPlan:async () => {started(); await suspended; return f.handles[1];},
    readObservation:async () => f.handles[2]});
  const pending = reader(f.request); await entered;
  f.handles[0].current = async () => false; resume();
  await assert.rejects(pending);
});

test('revalidates role after later current checks and keeps the original validity window', async () => {
  const f = fixture();
  const snapshot = await f.reader(f.request);
  f.handles[2].current = async () => {
    f.handles[0].current = async () => false;
    return true;
  };
  assert.equal(await snapshot.revalidate(), false);

  const g = fixture();
  const original = await g.reader(g.request);
  g.handles[1].validUntilMs = 200;
  assert.equal(await original.revalidate(), false);
});
