import assert from 'node:assert/strict';
import test from 'node:test';
import { localProjectId, taskHistoryPage } from './store.mjs';
import { historyPage, historyRequest } from '../../../project-overview/domain/history.mjs';
import { createHistorySession } from '../../../project-overview/application/history.mjs';

const task = { id: 'alpha/pr/7', project: 'sample' };
const scope = { projectId: localProjectId(task.project), taskId: task.id };
const at = '2025-01-01T00:00:00Z';
const entry = revision => ({ revision, at, after: task, reason: String(revision) });
const seqs = page => page.events.map(event => event.seq);
const descending = (start, count) => Array.from({ length: count }, (_, i) => start - i);

function fixture() {
  const other = { ...task, id: 'beta/pr/7' };
  return {
    tasks: [task, other],
    history: [
      ...Array.from({ length: 39 }, (_, i) => entry(i + 1)),
      { ...entry(99), at: '2001-01-01T00:00:00Z' },
      { ...entry(100), after: other },
      { ...entry(101), after: { ...task, project: 'elsewhere' } },
    ],
  };
}

test('同時刻の20件目を境界にし、21件目は次ページの先頭に残す', () => {
  const request = historyRequest(scope);
  const data = fixture();
  const first = taskHistoryPage(data, request);
  assert.deepEqual(seqs(first), descending(39, 20));
  assert.equal(first.hasMore, true);
  assert.deepEqual(first.next, { ...scope, at: Date.parse(at), seq: 20 });
  const last = taskHistoryPage(data, historyRequest({ ...scope, before: first.next }));
  assert.deepEqual(seqs(last), [...descending(19, 19), 99]);
  assert.equal(last.hasMore, false);
  assert.equal(last.next, null);
  const rows = [...first.events, ...last.events.slice(0, 2)];
  assert.deepEqual(historyPage(request, rows.slice(0, 21)), first);
  assert.throws(() => historyPage(request, rows), RangeError);
});

test('ページ間の追加は再読込で反映し、タスクには期間を設けない', async () => {
  const data = fixture();
  const requests = [];
  const session = createHistorySession(scope, {
    now: () => Date.parse('2026-01-01T00:00:00Z'),
    storage: () => null,
    changed() {},
    read(request) {
      requests.push(request);
      return taskHistoryPage(data, request);
    },
  });
  await session.toggle();
  assert.deepEqual(seqs(session.state.page), descending(39, 20));
  data.history.push(entry(102));
  await session.more();
  assert.deepEqual(seqs(session.state.page), [...descending(19, 19), 99]);
  assert.equal(session.canAcknowledge(), false);
  await session.reload();
  assert.deepEqual(seqs(session.state.page), [102, ...descending(39, 19)]);
  assert.deepEqual(requests.map(r => [r.from, r.since]), [[0, null], [0, null], [0, null]]);
});

test('廃止で境界イベントが消えても、保存したキーより古い履歴を読める', () => {
  const data = fixture();
  const { next } = taskHistoryPage(data, historyRequest(scope));
  data.history = data.history.filter(row => row.revision !== 20);
  data.history.push({ revision: 103, at, reason: '対象なし' });
  const page = taskHistoryPage(data, historyRequest({ ...scope, before: next }));
  assert.deepEqual(seqs(page), [...descending(19, 19), 99]);
  assert.equal(page.hasMore, false);
  assert.equal(page.next, null);
});
