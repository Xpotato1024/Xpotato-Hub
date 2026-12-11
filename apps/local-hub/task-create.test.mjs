import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { createServer } from './server.mjs';
import { loadData, writeData } from './storage/store.mjs';
import { viewRejection } from './tailnet-view.mjs';

test('手動起票の再送は別更新後も一件だけ記録し、未受理の版競合を区別する', async () => {
  const parent = await realpath(tmpdir());
  const dir = await mkdtemp(join(parent, 'hub-task-create-'));
  const at = new Date().toISOString();
  const path = join(dir, 'tasks.json');
  const ledger = { schemaVersion: 1, revision: 1, seededAt: at, updatedAt: at,
    sourceNote: 'Synthetic', sourceThread: null, tasks: [], history: [] };
  await writeData(path, ledger);
  const server = createServer(path);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const origin = 'http://127.0.0.1:' + server.address().port;
  const put = (request, from = origin) => fetch(origin + '/api/tasks', {
    method: 'PUT', headers: { Origin: from, 'Content-Type': 'application/json' }, body: JSON.stringify(request),
  });
  const original = { id: 'fixture-task', project: 'Synthetic research', title: 'Compare results',
    status: '未確認', nextAction: 'Check a fixture', owner: 'Researcher', deadline: null, updatedAt: at,
    verifiedAt: null, sourceUrl: null, progressThread: null, progressRef: null, notes: '', completionNote: '' };
  const intent = { revision: 1, task: original, create: true, reason: '手動起票', commandId: 'fixture-create' };
  try {
    assert.equal((await put(intent, 'https://example.invalid')).status, 403);
    const mirror = {listenIP: '100.64.0.3', listenPort: 4318, backendPort: server.address().port};
    const host = '100.64.0.3:4318';
    assert.equal(viewRejection({method: 'PUT', url: '/api/tasks', socket: {
      localAddress: mirror.listenIP, remoteAddress: '100.64.0.4',
    }, headers: {host}, rawHeaders: ['Host', host]}, mirror)?.[0], 403);
    const accepted = await put(intent);
    assert.equal(accepted.status, 200);
    await accepted.arrayBuffer();
    const edit = await put({revision: 2, task: {...original, nextAction: 'Record fixture results'},
      commandId: 'fixture-edit', reason: '次の行動を更新'});
    assert.equal(edit.status, 200);
    await edit.arrayBuffer();
    const replay = await put(intent);
    assert.equal(replay.status, 200);
    const snapshot = await replay.json();
    assert.equal(snapshot.tasks.find(t => t.id === original.id)?.nextAction, 'Record fixture results');
    assert.equal(snapshot.revision, 3);
    const stale = await put({...intent, commandId: 'fixture-other', task: {...original, id: 'other-fixture'}});
    assert.equal(stale.status, 409);
    assert.equal((await stale.json()).code, 'HUB_TASK_STALE_REVISION');
    const modified = await put({...intent, task: {...original, title: 'Changed during retry'}});
    assert.equal(modified.status, 409);
    assert.equal((await modified.json()).code, undefined);
    const duplicate = await put({...intent, revision: 3, commandId: 'fixture-duplicate'});
    assert.equal(duplicate.status, 400);
    await duplicate.arrayBuffer();
    const final = await loadData(path);
    assert.equal(final.revision, 3);
    assert.equal(final.tasks.length, 1);
    assert.equal(final.history.filter(h => h.operation === 'task.create').length, 1);
    assert.equal(final.history.filter(h => h.operation === 'task.update').length, 1);
    assert.equal(final.workflow.items.length, 0);
  } finally {
    await new Promise(resolve => server.close(resolve));
    const current = await realpath(dir);
    assert.equal(dirname(current), parent); assert.equal(current, dir);
    await rm(current, { recursive: true, force: true });
  }
});
