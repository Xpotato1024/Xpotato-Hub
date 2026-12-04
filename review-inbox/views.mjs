import { columns, connections, milestones, reviewContext, reviewRows, states } from './model.mjs';

const escape = value => String(value).replace(/[&<>"']/g, ch => ({
  '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
})[ch]);

const viewLabels = { review: 'レビュー', board: 'ボード', roadmap: 'ロードマップ' };
const columnLabels = { review: 'レビュー待ち', verify: '要確認', wait: '親待ち', done: '確認済み' };
const taskLabels = {
  first: '初回レビュー',
  rereview: '旧版をレビュー済み',
  hold: '対応待ち',
  done: '確認済み',
};

const icons = {
  review: '<path d="M4 5h16M4 12h16M4 19h10"/><path d="m17 17 2 2 4-4"/>',
  board: '<rect x="3" y="4" width="18" height="16" rx="2"/><path d="M9 4v16m6-16v16"/>',
  roadmap: '<circle cx="5" cy="17" r="2"/><circle cx="19" cy="7" r="2"/><path d="M7 17h6a3 3 0 0 0 0-6h-2a2 2 0 0 1 0-4h6"/>',
  next: '<path d="M4 12h15m-6-6 6 6-6 6"/>',
  back: '<path d="m14 5-7 7 7 7"/>',
};

function icon(name) {
  return '<svg class="icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' + icons[name] + '</svg>';
}

export function navigation(active) {
  return '<div class="nav-inner">' + Object.entries(viewLabels).map(([id, label]) =>
    '<button type="button" data-view="' + id + '"' + (id === active ? ' aria-current="page"' : '') + '>' + icon(id) + '<span>' + label + '</span></button>').join('') + '</div>';
}

function pageTitle(title) {
  return '<header class="page-title"><h1 tabindex="-1">' + title + '</h1></header>';
}

function sectionTitle(title, count) {
  return '<h2 class="section-title">' + title + ' <span class="count">' + count + '件</span></h2>';
}

function taskLabel(task) {
  return taskLabels[task] ?? '状態不明';
}

function signalText(flags) {
  return flags.map(flag => states[flag]?.text ?? flag).map(escape).join('・');
}

function row({ item, reviewTask, column, reasons = [] }) {
  const actionable = reviewTask === 'first' || reviewTask === 'rereview';
  const action = actionable ? '確認する' : '詳細を見る';
  const status = reviewTask === 'hold' && column === 'wait' ? '親待ち' : taskLabel(reviewTask);
  let preview = item.summary;
  if (actionable) preview = item.inspect;
  else if (reviewTask === 'hold') preview = reasons[0] ?? '確認の前に対応が必要です。';

  return '<li class="editorial-row" data-review-task="' + escape(reviewTask) + '">' +
    '<div class="row-topline"><span class="pr-id">PR #' + escape(item.number) + '</span><span class="row-task">' + status + '</span></div>' +
    '<h3 class="row-heading"><button type="button" class="row-open" data-pr="' + escape(item.number) + '" aria-label="PR #' + escape(item.number) + ' ' + escape(item.title) + '、' + action + '">' +
    '<span class="row-title">' + escape(item.title) + '</span><span class="row-action">' + action + icon('next') + '</span></button></h3>' +
    '<p class="row-preview">' + escape(preview) + '</p>' +
    '</li>';
}

function editorialList(rows) {
  if (!rows.length) return '<p class="empty">該当するPRはありません。</p>';
  return '<ul class="editorial-list">' + rows.map(item => row(item)).join('') + '</ul>';
}

function reviewGroups(sets, filter) {
  if (filter !== 'all') {
    const label = filter === 'held' ? 'レビュー前に対応が必要' : '今レビューできるPR';
    return '<section class="review-group"><h2 class="section-title">' + label + '</h2>' + editorialList(sets[filter]) + '</section>';
  }

  const completed = sets.all.filter(item => item.reviewTask === 'done');
  const sections = [
    ['今レビューできるPR', sets.actionable],
    ['レビュー前に対応が必要', sets.held],
    ['確認済み', completed],
  ];
  const content = sections.filter(([, items]) => items.length).map(([label, items]) =>
    '<section class="review-group"><h2 class="section-title">' + label + '</h2>' + editorialList(items) + '</section>').join('');
  return content || '<p class="empty">該当するPRはありません。</p>';
}

function review(rows, filter) {
  const allowed = new Set(['actionable', 'held', 'all']);
  const active = allowed.has(filter) ? filter : 'actionable';
  const groups = {
    actionable: reviewRows(rows, 'actionable'),
    held: reviewRows(rows, 'held'),
    all: reviewRows(rows, 'all'),
  };
  const counts = Object.fromEntries(Object.entries(groups).map(([key, items]) => [key, items.length]));
  const options = [
    ['actionable', '確認する'],
    ['held', '保留'],
    ['all', 'すべて'],
  ];
  const controls = options.map(([id, label]) =>
    '<button type="button" class="review-filter" id="filter-' + id + '" data-filter="' + id + '" aria-pressed="' + (active === id) + '"><span>' + label + '</span><span class="filter-count" aria-label="' + counts[id] + '件">' + counts[id] + '</span></button>').join('');
  return pageTitle('レビュー受信箱') +
    '<section class="review-section" aria-label="レビュー一覧"><div class="review-switcher" role="group" aria-label="表示するPR">' + controls + '</div>' +
    reviewGroups(groups, active) + '</section>';
}

function board(rows, column) {
  const groups = Object.fromEntries(Object.keys(columns).map(id => [id, rows.filter(item => item.column === id)]));
  const selected = groups[column] ? column : Object.keys(columns)[0];
  const controls = Object.keys(columns).map(id => {
    const label = columnLabels[id] ?? columns[id];
    return '<button type="button" data-column="' + id + '" aria-pressed="' + (id === selected) + '"><span>' + escape(label) + '</span><span class="filter-count" aria-label="' + groups[id].length + '件">' + groups[id].length + '</span></button>';
  }).join('');
  const label = columnLabels[selected] ?? columns[selected];
  return pageTitle('ボード') +
    '<div class="board-controls" role="group" aria-label="確認状況">' + controls + '</div>' +
    '<section class="board-list" aria-labelledby="board-list-title"><h2 id="board-list-title" class="section-title">' + escape(label) + ' <span class="count">' + groups[selected].length + '件</span></h2>' +
    editorialList(groups[selected]) + '</section>';
}

function roadmap(rows) {
  const format = new Intl.DateTimeFormat('ja-JP', { timeZone: 'UTC', year: 'numeric', month: 'short', day: 'numeric', weekday: 'short' });
  const groups = milestones(rows);
  const dated = groups.filter(group => group.date).map(({ date, rows: datedRows }) =>
    '<section class="milestone-list" aria-labelledby="date-' + date + '"><h2 id="date-' + date + '" class="section-title"><time datetime="' + date + '">' + format.format(new Date(date + 'T00:00:00Z')) + '</time> <span class="count">' + datedRows.length + '件</span></h2>' +
    editorialList(datedRows) + '</section>').join('');
  const undated = groups.find(group => !group.date)?.rows ?? [];
  return pageTitle('ロードマップ') +
    (dated ? '<div class="roadmap-list">' + dated + '</div>' : '') +
    '<section class="milestone-list unscheduled" aria-labelledby="undated-title"><h2 id="undated-title" class="section-title">日付未設定 <span class="count">' + undated.length + '件</span></h2>' +
    editorialList(undated) + '</section>';
}

export function page(state, rows) {
  if (state.view === 'board') return board(rows, state.column);
  if (state.view === 'roadmap') return roadmap(rows);
  return review(rows, state.filter);
}

function relationLabel(kind) {
  if (kind === 'confirmed') return '確認済み';
  if (kind === 'candidate') return '候補';
  return '不明';
}

function mergeLabel(item) {
  if (item?.connected === false) return '未接続';
  if (item?.connected !== true || typeof item.merged !== 'boolean') return '不明';
  return item.merged ? 'マージ済み' : '未マージ';
}

function relationRows(edges) {
  if (!edges.length) return '<p class="relation-empty">登録された関係はありません。</p>';
  return '<ul class="relation-list">' + edges.map(edge => {
    const title = edge.item ? escape(edge.item.title) : '参照先の情報なし';
    const content = '<span class="pr-id">PR #' + escape(edge.number) + '</span><span>' + title + '</span>';
    const link = edge.item
      ? '<button type="button" class="relation-open" data-related="' + escape(edge.direction + '-' + edge.number) + '" data-pr="' + escape(edge.number) + '">' + content + '</button>'
      : '<span class="relation-missing">' + content + '</span>';
    return '<li><span class="relation-kind">' + relationLabel(edge.kind) + ' · ' + mergeLabel(edge.item) + '</span>' + link + '</li>';
  }).join('') + '</ul>';
}

function graphNode(number, current) {
  return '<span class="graph-node' + (current ? ' current' : '') + '">PR #' + escape(number) + '</span>';
}

function relationGraph(item, edges) {
  if (!edges.length) {
    return '<figure class="graph"><figcaption>関係図</figcaption><div class="graph-single">' + graphNode(item.number, true) + '<span>表示できる関係はありません。</span></div></figure>';
  }
  const lines = edges.map(edge => {
    const parent = edge.direction === 'parent';
    const from = parent ? edge.number : item.number;
    const to = parent ? item.number : edge.number;
    const wireClass = edge.kind === 'confirmed' || edge.kind === 'candidate' ? ' graph-wire-' + edge.kind : '';
    return '<div class="graph-edge" data-direction="' + (parent ? 'parent' : 'child') + '" aria-label="PR #' + escape(from) + 'からPR #' + escape(to) + 'への関係">' +
      graphNode(from, !parent) + '<span class="graph-wire' + wireClass + '" aria-hidden="true"></span>' + graphNode(to, parent) +
      '<span class="graph-edge-label">' + relationLabel(edge.kind) + '</span></div>';
  }).join('');
  return '<figure class="graph"><figcaption>関係図 <span>親から子への向き</span></figcaption>' + lines + '</figure>';
}

function reviewStateLabel(item) {
  if (item.connected !== true) return '未接続';
  if (item.reviewedHead == null && item.reviewedBase == null) return '未確認';
  const pairs = [[item.head, item.reviewedHead], [item.base, item.reviewedBase]];
  const known = pairs.filter(pair => pair.every(value => typeof value === 'string' && value.trim().length > 0));
  if (known.some(([current, reviewed]) => current !== reviewed)) return '確認後に更新あり';
  return known.length === pairs.length ? '記録した版と一致' : '比較できません';
}

export function detail(item, all, nested) {
  const { parents, children } = connections(item, all);
  const { flags, reviewTask, reasons = [] } = reviewContext(item, all);
  const noParents = Array.isArray(item.parents) && item.parents.length === 0;
  const reasonList = reasons.length
    ? '<ul class="detail-reasons" aria-label="保留理由">' + reasons.map(reason => '<li>' + escape(reason) + '</li>').join('') + '</ul>'
    : '';
  const parentNote = parents.length
    ? relationRows(parents)
    : '<p class="relation-empty">' + (noParents ? '親PRは登録されていません。' : '親PRの情報は不明です。') + '</p>';
  const childNote = children.length ? relationRows(children) : '<p class="relation-empty">子PRの記録はありません。</p>';

  return '<div class="detail-bar"><button type="button" data-back>' + icon('back') + (nested ? '前のPRへ' : '一覧へ戻る') + '</button><span class="demo">デモ</span></div>' +
    '<div class="detail-body"><p class="detail-kicker">PR #' + escape(item.number) + '</p><h2 id="detail-title" tabindex="-1">' + escape(item.title) + '</h2><p class="detail-summary">' + escape(item.summary) + '</p>' +
    '<section class="detail-status" aria-labelledby="detail-status-title"><h3 id="detail-status-title">確認状況</h3><p class="detail-task">' + taskLabel(reviewTask) + '</p><p class="detail-signals" aria-label="状態">' + signalText(flags) + '</p>' + reasonList + '</section>' +
    '<section class="inspect"><h3>次に確認すること</h3><p>' + escape(item.inspect) + '</p></section>' +
    '<dl class="facts"><div><dt>CI</dt><dd>デモでは詳細を取得していません</dd></div><div><dt>レビュー記録</dt><dd>' + reviewStateLabel(item) + '</dd></div></dl>' +
    '<section class="relations" aria-labelledby="relations-title"><h3 id="relations-title">PRの関係</h3>' +
    '<h4>親PR</h4>' + parentNote + relationGraph(item, [...parents, ...children]) + '<h4>子PR</h4>' + childNote + '</section>' +
    '<section class="actions" aria-labelledby="actions-title"><h3 id="actions-title">操作</h3><p>このデモでは、マージや通知の操作は行いません。</p>' +
    '<button type="button" disabled>マージを許可</button><button type="button" disabled>Codexに返信</button></section></div>';
}
