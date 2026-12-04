import test from 'node:test';
import assert from 'node:assert/strict';
import { items, projects } from './fixtures.mjs';
import { columns, connections, milestones, projectRows, reviewRows, signals, states } from './model.mjs';
import { detail, page } from './views.mjs';
import { startDemo } from './server.mjs';

const rows = projectRows('komorebi', items);
const project = projects[0];
const item = number => rows.find(row => row.item.number === number).item;
const screen = (view, more = {}) => page({ view, filter: 'open', column: 'review', ...more }, rows, project);

test('すべてのfixtureを同一プロジェクト内の一意なPRに解決できる', () => {
  assert.equal(new Set(items.map(p => p.project + '/' + p.number)).size, items.length);
  for (const pr of items) {
    assert.ok(projects.some(p => p.id === pr.project));
    for (const edge of pr.parents ?? []) {
      assert.ok(['confirmed', 'candidate'].includes(edge.kind));
      assert.ok(items.some(p => p.project === pr.project && p.number === edge.number));
    }
  }
  assert.equal(projectRows('nagi', items).length, 2);
  assert.equal(connections(projectRows('nagi', items)[0].item, items).parents.length, 0);
  assert.deepEqual(connections(item(119), items).children.map(e => e.number), [128]);
});

test('証拠・依存・接続を区別し、情報不足から確認済を作らない', () => {
  const expected = new Map([
    [128, ['stale']], [126, ['waiting']], [125, ['stale']], [124, ['candidate']],
    [123, ['unknown']], [122, ['ready']], [121, ['cycle', 'waiting']],
    [120, ['cycle', 'waiting']], [119, ['verified']], [117, ['offline', 'unknown']],
  ]);
  for (const [number, flags] of expected) assert.deepEqual(signals(item(number), items), flags);
  assert.equal(states.unknown.tone, 'neutral');
  assert.equal(states.offline.tone, 'neutral');
  assert.deepEqual(signals(projectRows('nagi', items)[1].item, items), ['stale']);
  const missing = { ...item(119), parents: [{ number: 999, kind: 'confirmed' }] };
  assert.deepEqual(signals(missing, [missing]), ['unknown']);
});

test('循環の祖先、候補辺を含むループ、確認済の自己参照を区別する', () => {
  const child = { ...item(128), parents: [{ number: 121, kind: 'confirmed' }] };
  assert.deepEqual(signals(child, [...items.filter(p => p !== item(128)), child]), ['waiting']);
  const candidate = { ...item(121), parents: [{ number: 120, kind: 'candidate' }] };
  const changed = [...items.filter(p => p !== item(121)), candidate];
  assert.deepEqual(signals(candidate, changed), ['candidate']);
  assert.deepEqual(signals(item(120), changed), ['waiting']);
  const self = { ...item(128), parents: [{ number: 128, kind: 'confirmed' }] };
  assert.ok(signals(self, [self]).includes('cycle'));
});

test('絞り込みは複合状態にも一致し、各ボード列には主状態で一度だけ載る', () => {
  assert.deepEqual(reviewRows(rows, 'waiting').map(r => r.item.number), [126, 121, 120]);
  assert.equal(reviewRows(rows, 'open').length, rows.length - 1);
  assert.equal(reviewRows(rows, 'all').length, rows.length);
  const shown = [];
  for (const column of Object.keys(columns)) {
    const html = screen('board', { column });
    const visible = [...html.matchAll(/data-pr="(\d+)"/g)].map(m => Number(m[1]));
    assert.deepEqual(visible, rows.filter(row => row.column === column).map(r => r.item.number));
    shown.push(...visible);
    assert.equal((html.match(/aria-pressed="true"/g) ?? []).length, 1);
  }
  assert.equal(new Set(shown).size, rows.length);
  assert.equal(shown.length, rows.length);
});

test('ロードマップは日付順で、日付未定を推定せず、全PRを1回ずつ表示する', () => {
  const groups = milestones(rows);
  assert.deepEqual(groups.map(g => g.date), ['2026-12-04', '2026-12-07', '2026-12-09', '2026-12-11', null]);
  assert.deepEqual(groups.at(-1).rows.map(r => r.item.number), [124, 123, 120, 117]);
  const html = screen('roadmap');
  assert.ok(html.indexOf('日付未定') > html.lastIndexOf('</time>'));
  assert.equal((html.match(/data-pr=/g) ?? []).length, rows.length);
});

test('レビュー受信箱は #122 を推薦し、表示中にレビュー待ちがなければ推薦しない', () => {
  const featured = screen('review').match(/<article\b[^>]*>[\s\S]*?<\/article>/)?.[0];
  assert.ok(featured);
  assert.match(featured, /次に確認するPR/);
  assert.match(featured, /data-pr="122"/);

  const stale = screen('review', { filter: 'stale' });
  assert.match(stale, /data-pr="128"/);
  assert.doesNotMatch(stale, /次に確認するPR|data-pr="122"/);

  const sparse = projectRows('nagi', items);
  const html = page({ view: 'review', filter: 'cycle' }, sparse, projects[1]);
  assert.match(html, /該当するPRはありません/);
  assert.doesNotMatch(html, /次に確認するPR|data-pr=/);
  assert.match(page({ view: 'board', column: 'done' }, sparse, projects[1]), /該当するPRはありません/);
});

test('詳細のレビュー欄は新baseのCIが成功しても、レビューのheadとbaseが一致するまで現版としない', () => {
  const retargeted = { ...item(119), base: 'new-base', ciBase: 'new-base', ciStatus: 'success' };
  const html = detail(retargeted, items, false);
  assert.match(html, /<dt>レビュー<\/dt><dd>旧版で確認・再検証<\/dd>/);
  assert.doesNotMatch(html, /現版で確認済/);
  assert.match(html, /<dt>CI<\/dt>\s*<dd>詳細は未接続（Demo）<\/dd>/);
  assert.match(detail({ ...retargeted, reviewedBase: null }, items, false), /<dt>レビュー<\/dt><dd>不明<\/dd>/);
  assert.match(detail({ ...retargeted, reviewedBase: retargeted.base }, items, false), /<dt>レビュー<\/dt><dd>現版で確認済<\/dd>/);
  assert.match(detail(item(125), items, false), /<dt>レビュー<\/dt><dd>旧版で確認・再検証<\/dd>/);
});

test('共通詳細は候補と確認済の辺、親と子、関係不明と既知の空集合を表示し、操作は無効', () => {
  const parent = detail(item(122), items, false);
  assert.match(parent, /data-related="child-126"/);
  assert.match(detail(item(126), items, false), /data-related="parent-122"/);
  assert.match(parent, /wire confirmed/);
  assert.match(parent, /data-related="child-124"/);
  assert.match(parent, /wire candidate/);
  assert.match(parent, /親 → 子/);
  assert.match(detail(item(123), items, false), /不明（依存情報なし）/);
  assert.match(parent, /登録された親PRなし/);
  const unknown = { ...item(125), parents: undefined, merged: undefined };
  const child = { ...item(126), parents: [{ number: unknown.number, kind: 'unknown' }] };
  assert.match(detail(unknown, [unknown, child], false), /<h4>親PR<\/h4><p>不明/);
  const unknownEdge = detail(child, [unknown, child], false);
  assert.match(unknownEdge, /<small>不明<\/small>/);
  assert.match(unknownEdge, /<span class="edge-kind">不明 · 不明<\/span>/);
  for (const pr of items) {
    const html = detail(pr, items, false);
    const { parents, children } = connections(pr, items);
    assert.match(html, /<figure class="graph">/);
    if (!parents.length && !children.length) assert.ok(html.includes('<div class="graph-single"><span class="graph-node current">#' + pr.number + '</span>'));
    assert.match(html, /<dt>CI<\/dt>\s*<dd>詳細は未接続（Demo）<\/dd>/);
    assert.doesNotMatch(html, /実行通過/);
    assert.match(html, /<button type="button" disabled>マージを許可/);
    assert.match(html, /<button type="button" disabled>Codexに返信/);
  }
});

test('専用loopbackサーバーは表示資材のみを配信し、書き込みを拒否する', async t => {
  const server = await startDemo(0);
  t.after(() => new Promise(resolve => server.close(resolve)));
  assert.equal(server.address().address, '127.0.0.1');
  const base = 'http://127.0.0.1:' + server.address().port;
  const get = (path, method = 'GET') => fetch(base + path, { method, redirect: 'error' });
  for (const path of ['/', '/index.html', '/app.mjs', '/views.mjs', '/model.mjs', '/styles.css', '/fixtures.mjs']) {
    const response = await get(path);
    assert.equal(response.status, 200, path);
    assert.match(response.headers.get('content-security-policy'), /connect-src 'none'/);
    assert.match(response.headers.get('content-type'), path.endsWith('.mjs') ? /javascript/ : path.endsWith('.css') ? /css/ : /html/);
    assert.ok((await response.text()).length > 0);
  }
  assert.equal(await (await get('/', 'HEAD')).text(), '');
  for (const path of ['/README.md', '/server.mjs', '/runtime/data/tasks.json', '/api/approve', '/api/reply']) {
    assert.equal((await get(path)).status, 404);
    assert.equal((await get(path, 'POST')).status, 405);
  }
  for (const method of ['PUT', 'PATCH', 'DELETE']) assert.equal((await get('/', method)).status, 405);
});
