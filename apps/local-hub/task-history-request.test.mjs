import assert from 'node:assert/strict';
import test from 'node:test';
import { localProjectId, taskHistoryPage } from './storage/store.mjs';
import { taskHistoryRequest } from './task-history-request.mjs';

const task = { id: 'repo-a-42', project: '架空A' };
const projectId = localProjectId(task.project);
const cursor = { projectId, taskId: task.id, at: 1000, seq: 2 };
const parse = raw => taskHistoryRequest(projectId, task.id, raw);

test('範囲違いと不正な継続位置は同じ結果で拒否する', () => {
  for (const raw of ['', '{', 'null', '[]', 'false']) assert.equal(parse(raw), null);
  for (const patch of [
    { projectId: localProjectId('架空B') }, { taskId: 'repo-b-42' }, { taskId: null },
    { at: undefined }, { seq: undefined }, { at: -1 }, { at: 8640000000000001 },
    { seq: 0 }, { seq: 1.5 }, { seq: '2' }, { seq: Number.MAX_SAFE_INTEGER + 1 },
    { from: 0 }, { since: cursor },
  ]) assert.equal(parse(JSON.stringify({ ...cursor, ...patch })), null);
});

test('同時刻は連番降順で表示末尾を除き、古い時刻の大きい連番も読む', () => {
  const row = (revision, at) => ({ revision, at: new Date(at).toISOString(), after: task });
  const history = Array.from({ length: 21 }, (_, i) => row(i + 1, 1000));
  history.push(row(22, 999));
  const data = { tasks: [task], history };
  const first = taskHistoryPage(data, parse());
  assert.equal(first.events.length, 20);
  assert.deepEqual(first.next, cursor);
  history.push(row(23, 1000), row(24, 1001));
  const next = taskHistoryPage(data, parse(JSON.stringify(first.next)));
  assert.deepEqual(next.events.map(event => event.seq), [1, 22]);
  assert.equal(next.next, null);
  assert.equal(next.hasMore, false);
});
