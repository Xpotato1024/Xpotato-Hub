import { activity, review, actions } from "./model.mjs";

export const kinds = {
  active: "作業中", waiting: "予定/待機", stale: "更新途絶", unknown: "不明/未接続",
};

const paths = {
  progress: '<path d="M3 12h4l3-8 4 16 3-8h4"/>',
  relations: '<rect x="3" y="3" width="6" height="6" rx="1"/><rect x="15" y="15" width="6" height="6" rx="1"/><path d="M6 9v6a3 3 0 0 0 3 3h6"/>',
  history: '<circle cx="6" cy="5" r="2"/><circle cx="6" cy="19" r="2"/><circle cx="18" cy="19" r="2"/><path d="M6 7v10m12 0v-6a5 5 0 0 0-5-5h-2m3-3-3 3 3 3"/>',
  clock: '<circle cx="12" cy="12" r="8"/><path d="M12 7v5l3 2"/>',
  runner: '<rect x="3" y="4" width="18" height="13" rx="2"/><path d="M8 21h8m-4-4v4"/>',
  phase: '<path d="m4 12 8-8 8 8-8 8z"/>',
  chevron: '<path d="m9 6 6 6-6 6"/>',
  pause: '<path d="M9 5v14m6-14v14" stroke-width="3"/>',
  play: '<path d="m8 5 11 7-11 7z" fill="currentColor" stroke="none"/>',
};

export const icon = (name) => '<svg class="icon" aria-hidden="true" focusable="false" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round">' + paths[name] + '</svg>';
export const esc = (value) => String(value).replace(/[&<>"']/g, char => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[char]);
const clockFormatter = new Intl.DateTimeFormat("ja-JP", {timeZone:"Asia/Tokyo", hourCycle:"h23", hour:"2-digit", minute:"2-digit", second:"2-digit"});
const dayFormatter = new Intl.DateTimeFormat("ja-JP", {timeZone:"Asia/Tokyo", month:"2-digit", day:"2-digit"});
export const time = (ms) => clockFormatter.format(ms);
function observed(ms, now) {
  const day = dayFormatter.format(ms);
  const prefix = day === dayFormatter.format(now) ? "" : day + " ";
  return '<time datetime="' + new Date(ms).toISOString() + '" title="' + esc(new Date(ms).toLocaleString("ja-JP", {timeZone:"Asia/Tokyo"})) + ' JST">' + prefix + time(ms) + '</time>';
}
export const status = (kind) => '<span class="status ' + kind + '"><span class="status-dot" aria-hidden="true"></span>' + kinds[kind] + '</span>';

function observation(at, now) {
  return Number.isFinite(at) ? observed(at, now) : "時刻未確認";
}

const freshness = {
  fresh: "", disconnected: "通信途絶", expired: "更新途絶", "awaiting-heartbeat": "再接続後の観測待ち",
};

function runHTML(run, now, detail = false) {
  const state = freshness[run.freshness];
  const prefix = state ? '<span class="last-known">' + state + ' · 前回 </span>' : '';
  return prefix + esc(run.runner || "場所不明") + ' · ' + esc(run.phase || "フェーズ未確認") +
    ' · 最終観測 ' + observation(run.observedAt, now) + (detail ? ' · 実行 ID ' + esc(run.runId) : '');
}

function planHTML(plan, now) {
  return (plan.status === "planned" ? "予定" : "待機") + ' · ' + esc(plan.phase || "内容未確認") +
    ' · 計画の更新 ' + observation(plan.observedAt, now);
}

const ciLabels = {
  running: "実行中", queued: "待機中", success: "成功", failure: "失敗", cancelled: "中止", unknown: "状態不明",
};

function actionHTML(record, now, detail = false) {
  if (!record || (!detail && record.status !== "running" && record.status !== "queued")) return "";
  const label = ciLabels[record.status] || ciLabels.unknown;
  const summary = "GitHub Actions 最終記録 · CI " + label;
  if (!detail) return summary;
  return summary + (record.pr ? ' · PR ' + esc(record.pr) : '') + ' · 最終観測 ' + observation(record.observedAt, now);
}

function identity(task, catalog) {
  if (!task) return "参照先不明";
  return (catalog.repos?.get(task.repositoryId)?.name || task.repositoryId) + " / " + task.code;
}

export function rowLabel(task, frame, catalog) {
  const a = activity(frame.state, task, frame.now);
  const label = [identity(task, catalog), task.title, kinds[a.kind]];
  for (const run of a.runs) {
    label.push([freshness[run.freshness], run.runner || "場所不明", run.phase || "フェーズ未確認",
      "最終観測 " + time(run.observedAt)].filter(Boolean).join(" "));
  }
  if (a.plan?.phase) label.push(a.plan.phase);
  for (const edge of catalog.edges.filter(e => e.to === task.id && e.satisfied !== true)) {
    const neighbor = catalog.byId.get(edge.from);
    label.push(identity(neighbor, catalog) + (neighbor && edge.satisfied === false ? " の完了待ち" : " の充足は未確認") +
      "（" + (edge.source || "出典不明") + "）" + (edge.reason ? " " + edge.reason : ""));
  }
  const ci = actionHTML(actions(frame.state, task), frame.now);
  if (ci) label.push(ci);
  return label.join("、");
}

export function rowHTML(task, frame, repository, projectName) {
  const a = activity(frame.state, task, frame.now);
  const context = [projectName, repository].filter(Boolean).join(" / ");
  const slots = a.runs.slice(0, 2).map(run => runHTML(run, frame.now));
  if (!slots.length) slots.push(a.plan ? planHTML(a.plan, frame.now) : "作業観測なし");
  if (a.runs.length > 2) slots[1] = "ほか " + (a.runs.length - 2) + " 件 · " + slots[1];
  const runSlots = [0, 1].map(i => '<span class="run-slot" data-run-slot="' + (i + 1) + '"' +
    (slots[i] ? '>' + slots[i] : ' aria-hidden="true">&nbsp;') + '</span>').join("");
  const action = actions(frame.state, task);
  const ci = actionHTML(action, frame.now);
  return '<span class="row-body"><span class="row-topline">' + status(a.kind) +
    '<span class="row-id">' + esc(task.code) + '</span><span class="row-repo">' + esc(context || "リポジトリ未確認") +
    '</span></span><strong class="row-title">' + esc(task.title) + '</strong><span class="row-facts">' + runSlots +
    '</span><span class="ci-slot ci-signal"' + (ci ? ' data-ci="' + esc(action.status) + '"' : ' aria-hidden="true"') +
    '>' + ci + '</span></span><span class="row-open-icon">' + icon("chevron") + '</span>';
}

export function summaryHTML(tasks, frame) {
  const counts = {active:0, waiting:0, stale:0, unknown:0};
  for (const task of tasks) counts[activity(frame.state, task, frame.now).kind]++;
  return Object.entries(counts).map(([kind, count]) =>
    '<div class="metric">' + status(kind) + '<strong>' + count + '<small>件</small></strong></div>').join("");
}

function related(edge, catalog, direction) {
  const neighbor = catalog.byId.get(direction === "before" ? edge.from : edge.to);
  const state = edge.satisfied === null || !neighbor ? "充足不明" :
    edge.satisfied ? "充足" : direction === "before" ? "完了待ち" : "待機";
  return '<div class="neighbor"><div class="node-line"><span class="node-code">' + esc(identity(neighbor, catalog)) +
    '</span><span class="edge-state ' + (edge.satisfied ? "satisfied" : "pending") + '">' + state +
    '</span></div><strong>' + esc(neighbor?.title || "タスクの対応付けが未確認") +
    '</strong><span class="provenance">' + (edge.reason ? esc(edge.reason) + ' · ' : '') +
    '出典 · ' + esc(edge.source || "不明") + '</span></div>';
}

function details(task, frame, compact) {
  const a = activity(frame.state, task, frame.now);
  const facts = a.runs.map(run => runHTML(run, frame.now, !compact));
  if (a.plan) facts.push(planHTML(a.plan, frame.now));
  if (!facts.length) facts.push("作業観測なし");
  const ci = actionHTML(actions(frame.state, task), frame.now, true);
  if (ci) facts.push(ci);
  const record = review(frame.state, task);
  if (record) facts.push("PR " + esc(record.pr) + " · " + esc(record.ci) + " · 最終観測 " + observation(record.observedAt, frame.now));
  return (compact ? facts.slice(0, 2) : facts).map(value => '<span class="run-slot">' + value + '</span>').join("");
}

export function pathHTML(selected, frame, catalog, compact = false) {
  if (!selected) return '<p class="empty">対象タスクはありません。</p>';
  const incoming = catalog.edges.filter(edge => edge.to === selected.id);
  const outgoing = catalog.edges.filter(edge => edge.from === selected.id);
  function neighbors(edges, direction) {
    const shown = direction === "before" ? edges : edges.filter(edge => edge.satisfied === false);
    let html = shown.map(edge => related(edge, catalog, direction)).join("");
    if (!selected.edgesKnown || (direction === "after" && edges.some(edge => edge.satisfied === null))) {
      html += '<p class="path-empty">依存関係の全体は未確認</p>';
    } else if (!html) {
      html = '<p class="path-empty">' + (direction === "before" ? "登録された先行タスクなし" : "待機中の後続タスクなし") + '</p>';
    }
    return html;
  }
  const selectedNode = '<div class="selected-node"><div class="node-line"><span class="node-code">' +
    esc(identity(selected, catalog)) + '</span>' + status(activity(frame.state, selected, frame.now).kind) +
    '</div><strong>' + esc(selected.title) + '</strong><span class="row-facts">' + details(selected, frame, compact) + '</span></div>';
  const stage = (cls, label, content) => '<li class="stage ' + cls + '"><span class="stage-label">' + label +
    '</span><div class="stage-content">' + content + '</div></li>';
  return '<ol class="path">' + stage("before", "先行タスク", neighbors(incoming, "before")) +
    stage("current", "選択中のタスク", selectedNode) + stage("after", "このタスクを待つ後続", neighbors(outgoing, "after")) + '</ol>';
}

export function historyHTML(tasks, frame, repositories) {
  const rows = [];
  for (const task of tasks) {
    const record = review(frame.state, task);
    const action = actions(frame.state, task);
    if (!record && !action) continue;
    const repo = repositories.get(task.repositoryId)?.name || task.repositoryId;
    const pr = record ? '<span class="review-pr">PR ' + esc(record.pr) + ' · ' + esc(record.ci) +
      ' · 最終観測 ' + observation(record.observedAt, frame.now) + '</span>' : '';
    rows.push('<article class="history-row"><div><div class="row-topline"><span class="node-code">' +
      esc(repo) + ' / ' + esc(task.code) + '</span></div><h3 title="' + esc(task.title) + '">' + esc(task.title) +
      '</h3>' + pr + '</div><span class="history-time">' + actionHTML(action, frame.now, true) + '</span></article>');
  }
  return {count: rows.length, html: rows.join("") || '<p class="empty">この範囲に PR・CI の観測履歴はありません。</p>'};
}
