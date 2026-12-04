import test from 'node:test';
import assert from 'node:assert/strict';
import { items } from './fixtures.mjs';
import { connections, milestones, projectRows, related, reviewRows, signals, states } from './model.mjs';

function snapshot() {
  const all = structuredClone(items);
  const get = (number, project = 'komorebi') => all.find(p => p.project === project && p.number === number);
  return { all, get };
}

function recordIntegration(child, parent) {
  const edge = child.parents.find(e => e.number === parent.number);
  edge.integration = { parentHead: parent.head, head: child.head, base: child.base, status: 'verified' };
}

test('親 #119 のマージだけでは #128 のレビューに進めない', () => {
  const { all, get } = snapshot();
  const child = get(128);
  const parent = get(119);
  assert.equal(parent.merged, true);
  assert.deepEqual(signals(child, all), ['stale']); // fixture の証跡は旧 base 用
  delete child.parents[0].integration;
  assert.deepEqual(signals(child, all), ['stale']);
  child.reviewedHead = child.head;
  child.reviewedBase = child.base;
  assert.deepEqual(signals(child, all), ['stale']);
  recordIntegration(child, parent);
  assert.deepEqual(signals(child, all), ['verified']);
  child.reviewedHead = null;
  child.reviewedBase = null;
  assert.deepEqual(signals(child, all), ['ready']);
});

test('CI を取り直しても、子 head・子 base・親 head の変更は各々統合証跡を失効させる', () => {
  for (const revision of ['head', 'base', 'parentHead']) {
    const { all, get } = snapshot();
    const child = get(128);
    const parent = get(119);
    recordIntegration(child, parent);
    if (revision === 'parentHead') parent.head += '-new';
    else child[revision] += '-new';
    child.ciHead = child.head;
    child.ciBase = child.base;
    assert.deepEqual(signals(child, all), ['stale'], revision);
    recordIntegration(child, parent);
    assert.deepEqual(signals(child, all), ['ready'], revision);
  }
});

test('確認済の親は個別に統合の証跡が必要', () => {
  const { all, get } = snapshot();
  const child = get(128);
  const second = get(122);
  recordIntegration(child, get(119));
  child.parents.push({ number: second.number, kind: 'confirmed' });
  assert.deepEqual(signals(child, all), ['waiting']);
  second.merged = true;
  assert.deepEqual(signals(child, all), ['stale']);
  recordIntegration(child, second);
  child.parents[1].integration.status = 'pending';
  assert.deepEqual(signals(child, all), ['stale']);
  child.parents[1].integration.status = 'verified';
  assert.deepEqual(signals(child, all), ['ready']);
  second.connected = false;
  assert.deepEqual(signals(child, all), ['unknown']);
});

test('同じ head をレビュー済みでも、CI の出所・結果・評価対象を照合する', () => {
  const { all, get } = snapshot();
  const pr = get(119);
  assert.equal(pr.reviewedHead, pr.head);
  const cases = [
    [{ ciStatus: 'failed' }, 'stale'], [{ ciStatus: 'pending' }, 'unknown'],
    [{ ciStatus: 'unknown' }, 'unknown'], [{ ciStatus: undefined }, 'unknown'],
    [{ ciProvider: 'local' }, 'unknown'], [{ ciSource: 'local-only' }, 'unknown'],
    [{ ciProvider: undefined }, 'unknown'], [{ ciSource: undefined }, 'unknown'],
    [{ ciHead: 'old' }, 'stale'], [{ ciBase: 'old' }, 'stale'],
    [{ ciHead: undefined }, 'unknown'], [{ ciBase: undefined }, 'unknown'],
    [{ head: undefined, ciHead: undefined, reviewedHead: undefined }, 'unknown'],
    [{ base: ' ', ciBase: ' ' }, 'unknown'],
  ];
  for (const [overrides, expected] of cases) {
    assert.deepEqual(signals({ ...pr, ...overrides }, all), [expected], Object.keys(overrides).join(', '));
  }
  assert.deepEqual(signals(pr, all), ['verified']);
  assert.deepEqual(signals({ ...pr, reviewedHead: null, reviewedBase: null }, all), ['ready']);
  assert.deepEqual(signals({ ...pr, reviewedHead: 'old' }, all), ['stale']);
});

test('同一 head のまま base を変えると、新 base の CI 成功後も旧レビューは再検証のまま', () => {
  const { all, get } = snapshot();
  const pr = get(119);
  assert.deepEqual(signals(pr, all), ['verified']);
  pr.base += '-new';
  assert.deepEqual(signals(pr, all), ['stale']);
  pr.ciBase = pr.base;
  pr.ciStatus = 'success';
  assert.deepEqual(signals(pr, all), ['stale']);
  pr.reviewedBase = pr.base;
  assert.deepEqual(signals(pr, all), ['verified']);
});

test('レビュー証跡の head と base の片方しか判明しない場合は不明', () => {
  const { all, get } = snapshot();
  const pr = get(119);
  for (const field of ['reviewedHead', 'reviewedBase']) {
    for (const missing of [undefined, null, '  ']) {
      assert.deepEqual(signals({ ...pr, [field]: missing }, all), ['unknown'], field);
    }
  }
});

test('親一覧の欠落・未知の辺・参照先不明と、依存なしを区別する', () => {
  const { all, get } = snapshot();
  const pr = get(122);
  for (const parents of [undefined, null, {}, [null], [{ number: 119, kind: 'future-kind' }],
    [{ number: 999, kind: 'confirmed' }]]) {
    pr.parents = parents;
    assert.deepEqual(signals(pr, all), ['unknown']);
    assert.doesNotThrow(() => connections(pr, all));
  }
  pr.parents = [];
  assert.deepEqual(signals(pr, all), ['ready']);
  pr.parents = [{ number: 119, kind: 'candidate' }];
  assert.deepEqual(signals(pr, all), ['candidate']);
});

test('循環に入るのは閉路の構成員だけで、外部の子と孫は親待ち', () => {
  const { all, get } = snapshot();
  const member = get(121);
  const child = get(126);
  const grandchild = get(128);
  // 親がマージ済みで統合証跡があっても、閉路に依存している間は待つ。
  member.merged = child.merged = true;
  child.parents = [{ number: member.number, kind: 'confirmed' }];
  grandchild.parents = [{ number: child.number, kind: 'confirmed' }];
  recordIntegration(child, member);
  recordIntegration(grandchild, child);
  assert.equal(signals({ ...member }, all)[0], 'cycle');
  assert.equal(signals(get(120), all)[0], 'cycle');
  assert.deepEqual(signals(child, all), ['waiting']);
  assert.deepEqual(signals(grandchild, all), ['waiting']);
  get(120).parents[0].kind = 'candidate';
  assert.deepEqual(signals(child, all), ['ready']);
});

test('ロードマップは空・欠落日をすべて末尾の未定グループに一度だけ含める', () => {
  const rows = [{ date: '' }, { date: '2026-12-09' }, {}, { date: '  ' }, { date: null },
    { date: '2026-12-04' }, { date: '2026-12-09' }].map(item => ({ item }));
  assert.deepEqual(milestones(rows), [
    { date: '2026-12-04', rows: [rows[5]] },
    { date: '2026-12-09', rows: [rows[1], rows[6]] },
    { date: null, rows: [rows[0], rows[2], rows[3], rows[4]] },
  ]);
  assert.deepEqual(milestones([]), [{ date: null, rows: [] }]);
});

test('ロードマップは実在する ISO 暦日のみを使い、形式違いと存在しない日は未定にする', () => {
  const leapDay = { item: { date: '2024-02-29' } };
  const invalid = ['invalid', '2026-2-09', '2026/12/09', '2026-12-09T00:00:00Z',
    '2026-02-29', '2026-04-31', '2026-13-01', '2026-12-00'].map(date => ({ item: { date } }));
  assert.deepEqual(milestones([...invalid, leapDay]), [
    { date: '2024-02-29', rows: [leapDay] },
    { date: null, rows: invalid },
  ]);
});

test('同じ PR 番号が別 project にあっても、親子リンク・列・フィルタは既存契約で引ける', () => {
  const { all, get } = snapshot();
  const parent = get(119);
  const child = get(128);
  const other = get(128, 'nagi');
  assert.equal(related(parent, 128, all), child);
  assert.deepEqual(connections(parent, all).children.map(edge => edge.item), [child]);
  assert.deepEqual(connections(child, all).parents.map(edge => edge.item), [parent]);
  assert.deepEqual(connections(other, all), { parents: [], children: [] });
  other.parents = [{ number: parent.number, kind: 'confirmed' }];
  assert.deepEqual(signals(other, all), ['unknown']);
  const rows = projectRows('komorebi', all);
  assert.ok(rows.every(row => row.flags.every(flag => Object.hasOwn(states, flag))));
  assert.equal(rows.find(row => row.item === child).column, 'verify');
  assert.equal(rows.find(row => row.item === parent).column, 'done');
  assert.ok(reviewRows(rows, 'stale').some(row => row.item === child));
  assert.ok(!reviewRows(rows, 'open').some(row => row.item === parent));
});
