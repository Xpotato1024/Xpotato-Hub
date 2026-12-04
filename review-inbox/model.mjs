export const views = { review: 'レビュー', board: 'ボード', roadmap: 'ロードマップ' };
export const columns = { review: 'レビュー待ち', verify: '要確認', wait: '親待ち', done: '確認済み' };
export const states = {
  ready:     { text: 'レビュー待ち', mark: '○', tone: 'info', column: 'review' },
  verified:  { text: '確認済', mark: '✓', tone: 'good', column: 'done' },
  candidate: { text: '依存候補', mark: '◇', tone: 'caution', column: 'verify' },
  unknown:   { text: '不明', mark: '?', tone: 'neutral', column: 'verify' },
  offline:   { text: '未接続', mark: '∅', tone: 'neutral', column: 'verify' },
  waiting:   { text: '親待ち', mark: '⌛', tone: 'caution', column: 'wait' },
  cycle:     { text: '循環', mark: '↻', tone: 'danger', column: 'verify' },
  stale:     { text: '再検証', mark: '↺', tone: 'caution', column: 'verify' },
};

export function related(item, number, all) {
  // 各 project が単一リポジトリを表す fixture 専用の仮キー。実データには repo ID + PR番号が必要。
  return all.find(p => p.project === item.project && p.number === number);
}

function edgesOf(item) {
  return Array.isArray(item.parents) ? item.parents : [];
}

// 起点に戻る閉路は「循環」、確認済の親をたどった先だけにある閉路は「親待ち」。
function cycleState(item, all) {
  const seen = new Set();
  const path = new Set();
  let state = null;
  function visit(current) {
    if (path.has(current.number)) {
      if (current.number === item.number) state = 'cycle';
      else state ??= 'waiting';
      return;
    }
    if (seen.has(current.number)) return;
    seen.add(current.number);
    path.add(current.number);
    for (const edge of edgesOf(current)) {
      if (edge?.kind !== 'confirmed') continue;
      const parent = related(item, edge.number, all);
      if (parent) visit(parent);
    }
    path.delete(current.number);
  }
  visit(item);
  return state;
}

function hasRevision(value) {
  return typeof value === 'string' && value.trim().length > 0;
}

function changed(recorded, current) {
  return hasRevision(recorded) && hasRevision(current) && recorded !== current;
}

function integrated(proof, parent, child) {
  return proof?.status === 'verified' &&
    hasRevision(parent.head) && proof.parentHead === parent.head &&
    hasRevision(child.head) && proof.head === child.head &&
    hasRevision(child.base) && proof.base === child.base;
}

function parentState(edge, item, all) {
  if (edge?.kind === 'candidate') return 'candidate';
  if (edge?.kind !== 'confirmed') return 'unknown';
  const parent = related(item, edge.number, all);
  if (parent?.connected !== true || typeof parent.merged !== 'boolean') return 'unknown';
  if (!parent.merged) return 'waiting';
  return integrated(edge.integration, parent, item) ? null : 'stale';
}

function ciState(item) {
  // ciStatus は fixture で正規化した check-run の結果。
  if (item.ciProvider !== 'github' || item.ciSource !== 'check-run') return 'unknown';
  if (![item.head, item.base, item.ciHead, item.ciBase].every(hasRevision)) return 'unknown';
  if (changed(item.ciHead, item.head) || changed(item.ciBase, item.base)) return 'stale';
  if (item.ciStatus === 'failed') return 'stale';
  return item.ciStatus === 'success' ? null : 'unknown';
}

function reviewState({ head, base, reviewedHead, reviewedBase }) {
  if (reviewedHead == null && reviewedBase == null) return 'ready';
  if (changed(reviewedHead, head) || changed(reviewedBase, base)) return 'stale';
  if (![head, base, reviewedHead, reviewedBase].every(hasRevision)) return 'unknown';
  return 'verified';
}

export function reviewContext(item, all) {
  const dependencies = edgesOf(item).map(edge => ({ edge, state: parentState(edge, item, all) }));
  const parentStates = dependencies.map(parent => parent.state);
  const ci = ciState(item);
  const review = reviewState(item);
  const cycle = cycleState(item, all);
  const flags = new Set();
  if (item.connected !== true) flags.add('offline');
  if (cycle) flags.add(cycle);
  if (ci === 'stale' || review === 'stale' || parentStates.includes('stale')) flags.add('stale');
  if (ci === 'unknown' || review === 'unknown' || !Array.isArray(item.parents) || parentStates.includes('unknown')) flags.add('unknown');
  if (parentStates.includes('waiting')) flags.add('waiting');
  if (parentStates.includes('candidate')) flags.add('candidate');

  const reasons = [];
  if (item.connected !== true) reasons.push('未接続のため、最新の状態を取得できていません。');
  if (cycle === 'cycle') reasons.push('親子関係が循環しています。取り込み順を見直してください。');
  if (cycle === 'waiting') reasons.push('依存先に循環があり、取り込み順が決まっていません。');
  if (ci === 'unknown') reasons.push('現版のCI結果を確認できません。');
  if (ci === 'stale') {
    reasons.push(changed(item.ciHead, item.head) || changed(item.ciBase, item.base)
      ? 'CIの結果が旧版のものです。現版で再検証してください。'
      : '現版のCIが失敗しています。結果を確認してください。');
  }
  if (review === 'unknown') reasons.push('どの版をレビューしたか特定できません。');
  if (!Array.isArray(item.parents)) reasons.push('親PRの情報がありません。');
  for (const { edge, state } of dependencies) {
    const parent = edge?.number != null ? '#' + edge.number : '親PR';
    if (state === 'waiting') reasons.push(parent + ' の取り込み待ちです。');
    if (state === 'candidate') reasons.push(parent + ' は親の候補です。依存するか確認してください。');
    if (state === 'unknown') reasons.push(parent + ' との依存関係、または取り込み状況が不明です。');
    if (state === 'stale') reasons.push(parent + ' の変更が現版に含まれるか、再検証が必要です。');
  }
  const reviewTask = reasons.length ? 'hold' : { ready: 'first', stale: 'rereview', verified: 'done' }[review];
  return { flags: flags.size ? [...flags] : [review], reviewTask, reasons };
}

export function signals(item, all) {
  return reviewContext(item, all).flags;
}

export function projectRows(project, all) {
  return all.filter(p => p.project === project).map(item => {
    const context = reviewContext(item, all);
    return { item, ...context, column: states[context.flags[0]].column };
  });
}

export function reviewRows(rows, filter) {
  if (filter === 'actionable') {
    return [...rows.filter(row => row.reviewTask === 'first'), ...rows.filter(row => row.reviewTask === 'rereview')];
  }
  if (filter === 'held') return rows.filter(row => row.reviewTask === 'hold');
  if (filter === 'all') return rows;
  if (filter === 'open') return rows.filter(row => row.column !== 'done');
  return rows.filter(row => row.flags.includes(filter));
}

function milestoneDate(value) {
  const date = typeof value === 'string' ? value.trim() : '';
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return null;
  const parsed = new Date(date);
  // 2月30日などが翌月に繰り上がった場合も未定にする。
  return Number.isFinite(parsed.getTime()) && parsed.toISOString().slice(0, 10) === date ? date : null;
}

export function milestones(rows) {
  const groups = new Map([[null, []]]);
  for (const row of rows) {
    const date = milestoneDate(row.item.date);
    if (!groups.has(date)) groups.set(date, []);
    groups.get(date).push(row);
  }
  const dates = [...groups.keys()].filter(date => date !== null).sort();
  return [...dates, null].map(date => ({ date, rows: groups.get(date) }));
}

export function connections(item, all) {
  const parents = edgesOf(item).filter(edge => edge?.number != null).map(edge => ({
    ...edge, item: related(item, edge.number, all), direction: 'parent',
  }));
  const children = all.filter(p => p.project === item.project).flatMap(child =>
    edgesOf(child).filter(edge => edge?.number === item.number).map(edge => ({
      number: child.number, kind: edge.kind, item: child, direction: 'child',
    })));
  return { parents, children };
}
