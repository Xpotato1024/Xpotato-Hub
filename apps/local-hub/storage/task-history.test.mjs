import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createTaskHistoryReader, localProjectId, taskHistoryPage, writeData } from './store.mjs';
import { historyRequest } from '../../../project-overview/domain/history.mjs';

test('タスク履歴は21件目で続きを判定し、表示末尾を除いて次のページを読む', () => {
  const task = { id: 'sample-task', project: '架空プロジェクト' };
  const projectId = localProjectId(task.project);
  const at = '2026-01-01T00:00:00.000Z';
  const history = Array.from({ length: 22 }, (_, index) => ({
    revision: index + 1, at,
    reason: `架空の変更 ${index + 1}`, after: task,
  }));
  history.push(
    { revision: 23, at, reason: '別タスクの変更', after: { ...task, id: 'other-task' } },
    { revision: 24, at, reason: '別プロジェクトの変更', after: { ...task, project: '別の架空プロジェクト' } },
  );
  const data = { tasks: [task], history };
  const request = historyRequest({ projectId, taskId: task.id });

  const first = taskHistoryPage(data, request);
  assert.deepEqual(first.events.map(event => event.seq),
    Array.from({ length: 20 }, (_, index) => 22 - index));
  assert.equal(first.hasMore, true);
  assert.deepEqual(first.next, { projectId, taskId: task.id, at: Date.parse(at), seq: 3 });
  assert.ok(first.events.every(event => event.projectId === projectId &&
    event.taskIds.length === 1 && event.taskIds[0] === task.id));

  const second = taskHistoryPage(data, historyRequest({ ...request, before: first.next }));
  assert.deepEqual(second.events.map(event => event.seq), [2, 1]);
  assert.equal(second.hasMore, false);
  assert.equal(second.next, null);

  const exact = taskHistoryPage({ ...data, history: history.slice(0, 20) }, request);
  assert.equal(exact.events.length, 20);
  assert.equal(exact.hasMore, false);
  assert.equal(exact.next, null);
});

function fixtureTask(at) {
  return { id:'sample-task', project:'架空プロジェクト', title:'テスト', status:'未確認',
    nextAction:'確認', owner:'担当', deadline:null, updatedAt:at, verifiedAt:null,
    sourceUrl:null, progressThread:null, progressRef:null, notes:'', completionNote:'' };
}

test('同じ原本では索引を共有し、原本の置換後は再構築する', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'hub-history-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, 'tasks.json');
  const at = '2026-01-01T00:00:00.000Z';
  const task = fixtureTask(at);
  const ledger = { schemaVersion:1, revision:1, seededAt:at, updatedAt:at, sourceNote:'fixture',
    sourceThread:null, tasks:[task], history:[] };
  const scope = historyRequest({ projectId:localProjectId(task.project), taskId:task.id });
  await writeData(path, ledger);
  const read = createTaskHistoryReader(path);
  const [first, second] = await Promise.all([read(), read()]);
  assert.equal(first, second);
  assert.equal(first(scope).events.length, 0);
  await writeData(path, { ...ledger, revision:2, history:[{ revision:2, at,
    reason:'確認中', before:task, after:task }] });
  const third = await read();
  assert.notEqual(third, first);
  assert.deepEqual(third(scope).events.map(event => event.seq), [2]);
  assert.equal(await read(), third);
  await writeFile(path, 'invalid', 'utf8');
  await assert.rejects(read, SyntaxError);
});

test('タスク履歴は期間を無視し、先頭に追加されても公開順の続きを返す', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'hub-history-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, 'tasks.json');
  const at = '2020-01-01T00:00:00.000Z';
  const later = '2026-01-01T00:00:00.000Z';
  const task = fixtureTask(at);
  const history = Array.from({ length:41 }, (_, i) => ({
    revision:i + 2, at:i === 0 ? later : at, reason:'変更', before:task, after:task,
  }));
  const ledger = { schemaVersion:1, revision:42, seededAt:at, updatedAt:later, sourceNote:'fixture',
    sourceThread:null, tasks:[task], history };
  await writeData(path, ledger);
  const read = createTaskHistoryReader(path);
  const scope = { projectId:localProjectId(task.project), taskId:task.id };
  const request = historyRequest({ ...scope, from:Date.parse(later),
    since:{ ...scope, at:Date.parse(at), seq:40 } });
  const page = await read();
  const first = page(request);
  assert.deepEqual(first.next, { ...scope, at:Date.parse(at), seq:24 });

  history.push({ revision:43, at:later, reason:'追加', before:task, after:task });
  await writeData(path, { ...ledger, revision:43 });
  const refreshed = await read();
  assert.equal(refreshed(request).events[0].seq, 43);
  const second = refreshed(historyRequest({ ...request, before:first.next }));
  assert.deepEqual(second.next, { ...scope, at:Date.parse(at), seq:4 });
  const last = (await read())(historyRequest({ ...request, before:second.next }));
  assert.equal(last.hasMore, false);
  assert.deepEqual([first, second, last].flatMap(p => p.events.map(e => e.seq)),
    [2, ...Array.from({ length:40 }, (_, i) => 42 - i)]);
});
