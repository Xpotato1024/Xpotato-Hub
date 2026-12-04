import { columns, connections, milestones, reviewRows, signals, states, views } from './model.mjs';

const escape = value => String(value).replace(/[&<>"']/g, ch => ({
  '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
})[ch]);
const icons = {
  review: '<path d="m3 14 3-9h12l3 9v5H3z"/><path d="M3 14h5l2 3h4l2-3h5"/>',
  board: '<rect x="3" y="4" width="18" height="16" rx="2"/><path d="M9 4v16m6-16v16"/>',
  roadmap: '<circle cx="5" cy="17" r="2"/><circle cx="19" cy="7" r="2"/><path d="M7 17h6a3 3 0 0 0 0-6h-2a2 2 0 0 1 0-4h6"/>',
  arrow: '<path d="M4 12h15m-6-6 6 6-6 6"/>',
  next: '<path d="m9 5 7 7-7 7"/>',
  back: '<path d="m14 5-7 7 7 7"/>',
};
function icon(name) {
  return '<svg class="icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' + icons[name] + '</svg>';
}

export function navigation(active) {
  return '<div class="nav-inner">' + Object.entries(views).map(([id, label]) =>
    '<button type="button" data-view="' + id + '"' + (id === active ? ' aria-current="page"' : '') + '>' + icon(id) + label + '</button>').join('') + '</div>';
}

function badges(flags) {
  return flags.map(flag => {
    const state = states[flag] ?? { tone: 'neutral', mark: '?', text: flag };
    return '<span class="pill ' + escape(state.tone) + '"><span aria-hidden="true">' + escape(state.mark) + '</span>' + escape(state.text) + '</span>';
  }).join('');
}

function card({ item, flags }, showInspect) {
  return '<li><button type="button" class="card" data-pr="' + item.number + '">' +
    '<span class="card-meta"><span class="pr-id">#' + item.number + '</span>' + badges(flags) + '</span>' +
    '<span class="card-title">' + escape(item.title) + (showInspect ? '<br><small>' + escape(item.inspect) + '</small>' : '') + '</span>' +
    icon('next') + '</button></li>';
}

function list(rows, showInspect = false) {
  return rows.length ? '<ul class="cards">' + rows.map(row => card(row, showInspect)).join('') + '</ul>' : '<p class="empty">該当するPRはありません。</p>';
}

function sectionTitle(title, count) {
  return '<h2 class="section-title">' + title + ' <span class="count">' + count + '件</span></h2>';
}

function pageTitle(title, note) {
  return '<header class="page-title"><h1 tabindex="-1">' + title + '</h1><p>' + note + '</p></header>';
}

function focusCard({ item, flags }, code) {
  return '<article class="featured"><div class="featured-label"><span class="beacon" aria-hidden="true"></span>次に確認するPR</div>' +
    '<div class="feature-meta"><span class="pr-id">' + escape(code) + ' / #' + item.number + '</span>' + badges(flags) + '</div>' +
    '<h2>' + escape(item.title) + '</h2><p>表示中のPRで、状態が「' + escape(states.ready.text) + '」だけの最初の1件です。</p><p>' + escape(item.inspect) + '</p>' +
    '<button type="button" class="primary" data-pr="' + item.number + '">PRの詳細を開く ' + icon('arrow') + '</button></article>';
}

function reviewList(filtered, code) {
  const ready = filtered.find(row => row.flags.length === 1 && row.flags[0] === 'ready');
  if (ready) {
    const rest = filtered.filter(row => row !== ready);
    return focusCard(ready, code) + (rest.length ? sectionTitle('続きのPR', rest.length) + list(rest) : '');
  }
  const blocked = filtered.filter(row => row.column !== 'done');
  const done = filtered.filter(row => row.column === 'done');
  return '<h2 class="section-title">判断できるPRなし</h2>' + sectionTitle('詰まり解消リスト', blocked.length) + list(blocked, true) +
    (done.length ? sectionTitle(columns.done, done.length) + list(done) : '');
}

function review(rows, filter, code) {
  const options = { open: '未完了すべて', all: '全状態', ...Object.fromEntries(Object.entries(states).map(([id, state]) => [id, state.text])) };
  const filtered = reviewRows(rows, filter);
  const select = '<label class="filter-control">絞り込み<select id="filter">' + Object.entries(options).map(([id, label]) =>
    '<option value="' + id + '"' + (id === filter ? ' selected' : '') + '>' + label + '</option>').join('') + '</select></label>';
  return pageTitle('レビュー受信箱', '全' + rows.length + '件のうち、未完了 ' + rows.filter(r => r.column !== 'done').length + '件') +
    '<div class="filter-bar">' + select + '<span class="count">' + filtered.length + '件を表示</span></div>' +
    reviewList(filtered, code);
}

function board(rows, column) {
  const groups = Object.fromEntries(Object.keys(columns).map(id => [id, rows.filter(r => r.column === id)]));
  const controls = Object.entries(columns).map(([id, label]) => '<button type="button" data-column="' + id +
    '" aria-pressed="' + (id === column) + '">' + label + '<b>' + groups[id].length + '</b></button>').join('');
  return pageTitle('レビューボード', '架空のPRをレビュー状態別に表示します。GitHub Projects とは連携していません。') +
    '<div class="columns" role="group" aria-label="状態列">' + controls + '</div>' +
    sectionTitle(columns[column], groups[column].length) + list(groups[column]);
}

function roadmap(rows) {
  const format = new Intl.DateTimeFormat('ja-JP', { timeZone: 'UTC', year: 'numeric', month: 'short', day: 'numeric', weekday: 'short' });
  const groups = milestones(rows);
  const dated = groups.filter(g => g.date).map(({ date, rows }) =>
    '<section class="milestone">' + sectionTitle('<time datetime="' + date + '">' + format.format(new Date(date + 'T00:00:00Z')) + '</time>', rows.length) + list(rows) + '</section>').join('');
  const undated = groups.find(group => !group.date)?.rows ?? [];
  return pageTitle('ロードマップ', 'PRの期日一覧です。開始日と期間は未検証です。') +
    (dated ? '<div class="timeline">' + dated + '</div>' : '<p class="empty">日付のあるPRはありません。</p>') +
    '<section class="unscheduled">' + sectionTitle('日付未定', undated.length) + list(undated) + '</section>';
}

export function page(state, rows, project) {
  if (state.view === 'board') return board(rows, state.column);
  if (state.view === 'roadmap') return roadmap(rows);
  return review(rows, state.filter, project.code);
}

function edgeKind(kind) {
  return kind === 'confirmed' ? '確認済' : kind === 'candidate' ? '候補' : '不明';
}

function mergeLabel(item) {
  if (item?.connected === false) return '未接続';
  if (item?.connected !== true || typeof item.merged !== 'boolean') return '不明';
  return item.merged ? '取込済' : '未取込';
}

function edgeRows(edges) {
  return '<ul class="edges">' + edges.map(e => {
    const title = e.item ? escape(e.item.title) : '参照先不明';
    const content = '<span class="pr-id">#' + e.number + '</span> ' + title;
    const link = e.item ? '<button type="button" class="link" data-related="' + e.direction + '-' + e.number + '" data-pr="' + e.number + '">' + content + '</button>' : content;
    return '<li><span class="edge-kind">' + edgeKind(e.kind) + ' · ' + mergeLabel(e.item) + '</span>' + link + '</li>';
  }).join('') + '</ul>';
}

// 辺ごとに1行。多対一や循環も再帰展開せず、親 → 子を同じ向きで表示する。
function diagram(item, edges) {
  const node = (number, current) => '<span class="graph-node' + (current ? ' current' : '') + '">#' + number + '</span>';
  if (!edges.length) {
    return '<figure class="graph"><figcaption>依存図</figcaption><div class="graph-single">' +
      node(item.number, true) + '<small>表示できる依存関係なし</small></div></figure>';
  }
  const lines = edges.map(edge => {
    const parent = edge.direction === 'parent';
    const wire = edge.kind === 'confirmed' || edge.kind === 'candidate' ? ' class="wire ' + edge.kind + '"' : '';
    return '<div class="graph-edge">' + node(parent ? edge.number : item.number, !parent) +
      '<span' + wire + '><small>' + edgeKind(edge.kind) + '</small></span>' +
      node(parent ? item.number : edge.number, parent) + '</div>';
  }).join('');
  return '<figure class="graph"><figcaption>依存図 <span>親 → 子</span></figcaption>' + lines + '</figure>';
}

function reviewLabel({ connected, head, base, reviewedHead, reviewedBase }) {
  if (connected !== true) return '未接続';
  if (reviewedHead == null && reviewedBase == null) return '未確認';
  const pairs = [[head, reviewedHead], [base, reviewedBase]];
  const known = pairs.filter(pair => pair.every(value => typeof value === 'string' && value.trim().length > 0));
  if (known.some(([current, reviewed]) => current !== reviewed)) return '旧版で確認・再検証';
  return known.length === pairs.length ? '現版で確認済' : '不明';
}

export function detail(item, all, nested) {
  const { parents, children } = connections(item, all);
  const flags = signals(item, all);
  const noParents = Array.isArray(item.parents) && item.parents.length === 0;
  return '<div class="detail-bar"><button type="button" data-back>' + icon('back') + (nested ? '前のPRへ' : '一覧へ戻る') + '</button><span class="demo">Demo</span></div>' +
    '<div class="detail-body"><div class="detail-meta"><span class="pr-id">PR #' + item.number + '</span>' + badges(flags) + '</div>' +
    '<h2 id="detail-title" tabindex="-1">' + escape(item.title) + '</h2><p>' + escape(item.summary) + '</p>' +
    '<section class="inspect"><h3>次の確認</h3><p>' + escape(item.inspect) + '</p></section>' +
    '<dl class="facts"><div><dt>CI</dt> <dd>詳細は未接続（Demo）</dd></div><div><dt>レビュー</dt><dd>' + reviewLabel(item) + '</dd></div></dl>' +
    '<section class="relations"><h3>依存関係</h3>' + diagram(item, [...parents, ...children]) +
    '<h4>親PR</h4>' + (parents.length ? edgeRows(parents) : '<p>' + (noParents ? '登録された親PRなし' : '不明（依存情報なし）') + '</p>') +
    '<h4>子PR</h4>' + (children.length ? edgeRows(children) : '<p>この一覧に子PRの記録なし</p>') + '</section>' +
    '<section class="actions"><h3>操作</h3><p>Demoのため、許可と配送は無効です。</p>' +
    '<button type="button" disabled>マージを許可</button><button type="button" disabled>Codexに返信</button></section></div>';
}
