import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { localProjectId, writeData } from '../storage/store.mjs';
import { createDispatcher, protocolVersion } from './server.mjs';

test('hub_task_get は許可されたタスクの履歴だけを20件ずつ返す', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'mcp-history-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const dataPath = join(dir, 'tasks.json');
  const at = '2001-01-01T00:00:00.000Z';
  const task = { id: 'test-task', project: '架空', title: 'テスト', status: '未確認',
    nextAction: '確認', owner: '担当', deadline: null, updatedAt: at, verifiedAt: null,
    sourceUrl: null, progressThread: null, progressRef: null, notes: '詳細', completionNote: '' };
  const other = { ...task, id: 'other-task' };
  const history = Array.from({ length: 21 }, (_, i) => ({
    revision: i + 1, at: i ? at : '2001-01-02T00:00:00.000Z',
    reason: String(i + 1), before: null, after: task,
  }));
  history.push({ ...history[0], revision: 22, after: other },
    { ...history[0], revision: 23, after: { ...task, project: '別' } });
  await writeData(dataPath, { schemaVersion: 1, revision: 23, seededAt: at, updatedAt: at,
    sourceNote: '', sourceThread: null, tasks: [task, other], history });
  const dispatch = createDispatcher({ dataPath });
  const actor = { kind: 'agent', id: 'test-agent', taskIds: [task.id] };
  const rpc = (method, params, principal = actor) => dispatch({ jsonrpc: '2.0', id: 1, method,
    params: { ...params, _meta: {
      'io.modelcontextprotocol/protocolVersion': protocolVersion,
      'io.modelcontextprotocol/clientCapabilities': {},
    } } }, principal);
  const call = (args, principal) => rpc('tools/call', { name: 'hub_task_get', arguments: args }, principal);
  const taskId = task.id;
  assert.equal((await call({ taskId, before: {} })).error.code, -32602);
  const { tools } = (await rpc('tools/list', {})).result;
  assert.deepEqual(tools.find(tool => tool.name === 'hub_task_get').inputSchema.properties.taskId,
    { type: 'string', minLength: 1, maxLength: 2000 });
  // Plain calls keep the old authorization and lookup behavior. History alone
  // needs a canonical task ID for its cursor; these IDs cannot enter the ledger.
  for (const unlistedId of ['a', 'alpha/pr/7', 'a'.repeat(81)]) {
    assert.equal((await call({ taskId: unlistedId })).error.code, 1003);
    const scoped = { ...actor, taskIds: [unlistedId] };
    assert.equal((await call({ taskId: unlistedId }, scoped)).error.message, 'taskが見つかりません');
    assert.equal((await call({ taskId: unlistedId, history: { projectId: localProjectId(task.project) } }, scoped)).error.code, -32602);
  }
  const { structuredContent: detail } = (await call({ taskId })).result;
  assert.equal(detail.history, undefined);
  const projectId = detail.historyProject;
  assert.equal(projectId, localProjectId(task.project));
  const first = (await call({ taskId, history: { projectId } })).result;
  const page = first.structuredContent;
  assert.deepEqual(JSON.parse(first.content[0].text), page);
  assert.deepEqual(page.events.map(e => e.seq), [1, ...Array.from({ length: 19 }, (_, i) => 21 - i)]);
  assert.ok(!first.content[0].text.includes('詳細'));
  assert.equal(page.hasMore, true);
  assert.deepEqual(page.next, { projectId, taskId, at: Date.parse(at), seq: 3 });
  const read = before => call({ taskId, history: { projectId, before } });
  const last = (await read(page.next)).result.structuredContent;
  assert.deepEqual(last.events.map(e => e.seq), [2]);
  assert.equal(last.hasMore, false);
  assert.equal(last.next, null);
  assert.equal((await call({ taskId: other.id, history: { projectId } })).error.code, 1003);
  for (const invalid of [null, {}, { projectId: localProjectId('別') }, { projectId: 'x'.repeat(77) },
    { projectId, from: 0 }, { projectId, since: page.next }, { projectId, limit: 22 }]) {
    assert.equal((await call({ taskId, history: invalid })).error.code, -32602);
  }
  for (const before of [null, [], { ...page.next, taskId: other.id }, { ...page.next, seq: 0 },
    { ...page.next, at: 8.64e15 + 1 }, { ...page.next, projectId: localProjectId('別') },
    { ...page.next, extra: true }]) assert.equal((await read(before)).error.code, -32602);
});
