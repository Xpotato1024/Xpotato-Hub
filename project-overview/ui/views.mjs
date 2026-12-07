import { readTask } from "../application/progress.mjs";
import { buildPrerequisiteGraph } from "../domain/graph.mjs";
import { detailPathHTML as renderDetailPath, pathHTML as renderPath } from "./graph.mjs";
import {esc} from "./project-label.mjs";
import {taskLabelHTML, taskLabelText, taskScopeHTML, taskTitleHTML} from "./task-label.mjs";
import {repositoryName} from "../application/task-scope.mjs";
import {matchingCI} from "../application/filters.mjs";
import {demoCatalog} from "../application/demo-catalog.mjs";
export {esc};

export const kinds = {
  active: "作業中",
  approval: "承認待ち",
  waiting: "予定",
  stale: "更新途絶",
  unknown: "不明",
};

const paths = {
  progress: '<path d="M3 12h4l3-8 4 16 3-8h4"/>',
  relations: '<rect x="3" y="3" width="6" height="6" rx="1"/><rect x="15" y="15" width="6" height="6" rx="1"/><path d="M6 9v6a3 3 0 0 0 3 3h6"/>',
  agents: '<circle cx="9" cy="8" r="3"/><path d="M3.5 19a5.5 5.5 0 0 1 11 0m1-8a3 3 0 1 0 0-6m1 8a5 5 0 0 1 4 5"/>',
  history: '<circle cx="6" cy="5" r="2"/><circle cx="6" cy="19" r="2"/><circle cx="18" cy="19" r="2"/><path d="M6 7v10m12 0v-6a5 5 0 0 0-5-5h-2m3-3-3 3 3 3"/>',
  clock: '<circle cx="12" cy="12" r="8"/><path d="M12 7v5l3 2"/>',
  runner: '<rect x="3" y="4" width="18" height="13" rx="2"/><path d="M8 21h8m-4-4v4"/>',
  phase: '<path d="m4 12 8-8 8 8-8 8z"/>',
  chevron: '<path d="m9 6 6 6-6 6"/>',
  pause: '<path d="M9 5v14m6-14v14" stroke-width="3"/>',
  play: '<path d="m8 5 11 7-11 7z" fill="currentColor" stroke="none"/>',
};

const providerNames = {
  codex: "OpenAI Codex",
  claude: "Anthropic Claude",
  gemini: "Google Gemini",
  local: "ローカル",
};

const runStates = {
  active: "実行中",
  "waiting-approval": "承認待ち",
  approval: "承認待ち",
  completed: "完了",
};

const freshnessLabels = {
  fresh: "更新あり",
  disconnected: "接続途絶",
  expired: "更新途絶",
  "awaiting-heartbeat": "再接続後の更新待ち",
};

const connectionLabels = {
  connected: "接続中",
  disconnected: "切断",
  unknown: "接続不明",
};

const ciLabels = {
  running: "実行中",
  queued: "待機中",
  success: "成功",
  failure: "失敗",
  cancelled: "中止",
  unknown: "不明",
};

const evidenceLabels = {
  success:"CI成功", skipped:"CIスキップあり", neutral:"CI中立", cancelled:"CI中止",
  timed_out:"CIタイムアウト", running:"CI検証中", queued:"CI待機中", required:"必須チェック待ち",
  excluded:"CI対象外", unknown:"CI未確認", stale:"CI更新途絶",
};
const jobLabels = {...ciLabels, skipped:"スキップ", neutral:"中立", timed_out:"タイムアウト", missing:"必須チェック待ち", unknown:"未確認"};

export function evidenceLabel(ci) {
  if (ci?.status === "failure") return ci.remediation === "started" ? "CI失敗 · 対応中" : "CI失敗 · 未着手";
  return evidenceLabels[ci?.status] ?? evidenceLabels.unknown;
}

export function compactCI(ci) {
  return {
    label: evidenceLabel(ci),
    count: ci?.progress ? `完了 ${ci.progress.done}/${ci.progress.total}` : "",
    estimate: ci?.etaMinutes > 0 ? `残り約${ci.etaMinutes}分` : "",
  };
}

export function taskCompactCI(facts) {
  return facts?.ciRecords.length > 1 ?
    {label:"CI 評価記録 " + facts.ciRecords.length + " 件", count:"", estimate:""} : compactCI(facts?.ci);
}

const safeKinds = new Set(Object.keys(kinds));
const clockFormatter = new Intl.DateTimeFormat("ja-JP", {timeZone:"Asia/Tokyo", hourCycle:"h23", hour:"2-digit", minute:"2-digit", second:"2-digit"});
const dayFormatter = new Intl.DateTimeFormat("ja-JP", {timeZone:"Asia/Tokyo", month:"2-digit", day:"2-digit"});

export const icon = name => '<svg class="icon" aria-hidden="true" focusable="false" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round">' + (paths[name] || "") + "</svg>";
export const time = ms => clockFormatter.format(ms);

function observed(ms, now) {
  if (!Number.isFinite(ms) || Math.abs(ms) > 8.64e15) return "未確認";
  const day = dayFormatter.format(ms);
  const prefix = Number.isFinite(now) && day !== dayFormatter.format(now) ? day + " " : "";
  const date = new Date(ms);
  const title = date.toLocaleString("ja-JP", {timeZone:"Asia/Tokyo"}) + " JST";
  return '<time datetime="' + date.toISOString() + '" title="' + esc(title) + '">' + prefix + time(ms) + '</time>';
}

export const status = kind => {
  const safe = safeKinds.has(kind) ? kind : "unknown";
  return '<span class="status ' + safe + '"><span class="status-dot" aria-hidden="true"></span>' + kinds[safe] + '</span>';
};

function providerLabel(provider) {
  if (typeof provider !== "string" || !provider.trim()) return "エージェント不明";
  return providerNames[provider.toLowerCase()] || provider;
}

function agentName(run) {
  const provider = providerLabel(run.provider);
  const tool = typeof run.tool === "string" && run.tool.trim() ? run.tool : "ツール不明";
  return provider + " / " + tool;
}

function runStatus(run) {
  if (run.freshness !== "fresh") {
    return run.status === "waiting-approval" ? "最終観測は承認待ち" : "最終観測は実行中";
  }
  return runStates[run.status] || "状態不明";
}

function freshness(run) {
  return freshnessLabels[run.freshness] || "鮮度不明";
}

function connection(run) {
  return connectionLabels[run.connection] || "接続不明";
}

function phase(run) {
  return typeof run.phase === "string" && run.phase.trim() ? run.phase : "未確認";
}

function location(run) {
  return run.location || run.runner || "実行先不明";
}

// Shared labels for the branch diagram and the task-specific agent map.
export const taskStatusLabel = kind => kinds[safeKinds.has(kind) ? kind : "unknown"];
export const agentProviderLabel = providerLabel;
export const agentRunStatusLabel = runStatus;
export const agentFreshnessLabel = freshness;
export const agentConnectionLabel = connection;
export const agentPhaseLabel = phase;
export const agentLocationLabel = location;

function planLabel(plan) {
  if (!plan) return "予定の記録はありません";
  if (plan.status === "waiting") return "待機";
  if (plan.status === "planned") return "予定";
  return "予定状態不明";
}

function field(label, value, className = "") {
  return '<span class="run-fact' + (className ? " " + className : "") + '"><span class="field-label">' + label +
    '</span><span class="field-value">' + value + '</span></span>';
}

function runSummary(run, _now, slot) {
  const alias = run.alias || providerLabel(run.provider);
  const stalePrefix = run.freshness === "fresh" ? "" : '<span class="run-freshness">' + esc(freshness(run)) + '</span>';
  const approval = run.status === "waiting-approval" && run.freshness === "fresh"
    ? '<span class="run-state">承認待ち</span>' : "";
  return '<span class="run-card" data-run-card="' + slot + '"><span class="run-agent-line">' + stalePrefix +
    '<strong class="run-agent-name">' + esc(alias) + '</strong>' + approval + '</span>' +
    '<span class="run-meta-line"><span class="run-phase"><span class="field-label">段階</span>' + esc(phase(run)) + '</span>' +
    '<span class="run-location"><span class="field-label">実行先</span>' + esc(location(run)) + '</span></span></span>';
}

function planSummary(plan, _now) {
  return '<span class="plan-summary"><strong>' + esc(planLabel(plan)) + '</strong>' +
    (plan.phase ? field("内容", esc(plan.phase), "plan-phase") : '') + '</span>';
}

function actionLabel(record) {
  return ciLabels[record?.status] || ciLabels.unknown;
}

function evidenceSummaryHTML(ci) {
  const {label, count, estimate} = compactCI(ci);
  return ['<strong data-ci="' + esc(ci.status) + '">' + label + '</strong>',
    count && count + `（成功 ${ci.progress.passed}）`, estimate].filter(Boolean).join(" · ");
}

function evidenceDetailsHTML(ci, now, limit = 5) {
  const revision = {"pr-head":"PR head", "merge-candidate":"マージ候補", "merge-group":"マージグループ"}[ci.revision];
  const identity = ci.sha ? `${esc(ci.workflow)} · ${revision} <code>${esc(ci.sha.slice(0, 8))}</code>` +
    (ci.attempt === null ? "" : ` · 試行 ${ci.attempt}`) : "";
  const priority = ["failure", "timed_out", "cancelled", "missing", "running", "queued", "unknown", "neutral", "skipped", "success"];
  const sorted = [...ci.jobs].sort((a, b) => priority.indexOf(a.status) - priority.indexOf(b.status));
  const rows = sorted.slice(0, limit).map(job => '<li><span>' + esc(job.name) + '</span><span data-ci="' +
    esc(job.status) + '">' + esc(jobLabels[job.status]) + '</span><span>' + observed(job.at, now) + '</span></li>');
  const more = sorted.length > rows.length ? `<p>ほか ${sorted.length - rows.length} 件</p>` : "";
  return (ci.sha ? '<p class="ci-origin">' + identity +
      (ci.observedAt === null ? '' : ' · 確認 ' + observed(ci.observedAt, now)) + '</p>' : '') +
    (rows.length ? '<ul aria-label="ジョブの状態と最終更新">' + rows.join("") + '</ul>' : '') + more;
}

function evidenceHTML(ci, now, limit) {
  return '<section class="ci-evidence"><h3>GitHub CI <small>合成データ</small></h3>' +
    '<p>' + (ci.pr === null ? "評価対象 PR 未確認 · " : "PR #" + ci.pr + " · ") +
    evidenceSummaryHTML(ci) + '</p>' + evidenceDetailsHTML(ci, now, limit) + '</section>';
}

function reviewHTML(record, now) {
  if (!record) return "";
  const status = (record.ci || actionLabel({status:record.ciStatus})).replace(/^CI\s+/i, "");
  return '<span class="pr-history-item"><span class="field-label">最新PR記録</span>' +
    '<strong>PR ' + esc(record.pr) + '</strong><span class="pr-ci">CI ' + esc(status) + '</span>' +
    '<span class="pr-observed"><span class="field-label">最終確認</span>' + observed(record.observedAt, now) + '</span></span>';
}

function taskRuns(task, frame) {
  return readTask(frame, task).activity;
}

export function rowLabel(task, frame, catalog) {
  const facts = readTask(frame, task);
  const {activity} = facts;
  const label = [taskLabelText(task, catalog), "作業の観測 " + (kinds[activity.kind] || kinds.unknown)];
  for (const run of activity.runs || []) {
    label.push([agentName(run), run.alias && "別名 " + run.alias, runStatus(run), "段階 " + phase(run),
      "実行先 " + location(run), freshness(run), connection(run), "最終確認 " +
      (Number.isFinite(run.observedAt) ? time(run.observedAt) : "未確認")].filter(Boolean).join("、"));
  }
  if (activity.plan) label.push(planLabel(activity.plan) + "、" + (activity.plan.phase || "段階未確認"));
  label.push("GitHub CI（合成） " + taskCompactCI(facts).label);
  return label.join("。 ");
}

export function rowHTML(task, frame, catalog = demoCatalog) {
  const facts = readTask(frame, task);
  const {activity, ci} = facts;
  const runs = activity.runs || [];
  const slots = runs.slice(0, 2).map((run, index) => runSummary(run, frame.now, index + 1));
  if (!slots.length && activity.plan) {
    if (activity.plan.status !== "waiting") slots.push(planSummary(activity.plan, frame.now));
    else if (activity.plan.phase) slots.push(field("内容", esc(activity.plan.phase), "plan-phase"));
  }
  if (runs.length > 2) slots[1] += '<span class="run-overflow">ほか' + (runs.length - 2) + '件は詳細に表示</span>';
  const runSlots = [0, 1].map(index => '<span class="run-slot" data-run-slot="' + (index + 1) + '"' +
    (slots[index] ? '>' + slots[index] : ' aria-hidden="true">&nbsp;') + '</span>').join("");
  const observation = activity.kind === "approval" && runs.some(run => run.freshness === "fresh" && run.status === "waiting-approval")
    ? "" : status(activity.kind);
  return '<span class="row-body"><span class="row-topline hub-task-scope">' + taskScopeHTML(task, catalog) +
    '</span><strong class="row-title hub-task-title">' + taskTitleHTML(task, catalog) + '</strong>' + observation +
    '<span class="row-facts">' + runSlots + '</span><span class="ci-slot ci-signal"' +
    ' data-ci="' + esc(ci.status) + '">' + (ci.status === "running" ? "CI 実行中" : taskCompactCI(facts).label) +
    '</span></span><span class="row-open-icon">' + icon("chevron") + '</span>';
}

export function summaryHTML(tasks, frame) {
  const counts = {active:0, approval:0, waiting:0, stale:0, unknown:0};
  for (const task of tasks) {
    const kind = taskRuns(task, frame).kind;
    counts[kind in counts ? kind : "unknown"]++;
  }
  return Object.entries(counts).map(([kind, count]) =>
    '<div class="metric">' + status(kind) + '<strong>' + count + '<small>件</small></strong></div>').join("");
}

function focusedCertainty(edge) {
  if (edge.certainty === "candidate") return "候補";
  if (edge.certainty === "unknown") return "関係未確認";
  return "確定";
}

function focusedReadiness(edge) {
  if (edge.certainty !== "confirmed") return "";
  if (edge.satisfied === true) return "充足";
  if (edge.satisfied === false) return "未完了";
  return "充足不明";
}

function focusedRelationItem(edge, direction, catalog) {
  const before = direction === "before";
  const neighborId = before ? edge.from : edge.to;
  const neighbor = neighborId === null ? null : catalog.byId.get(neighborId);
  const certainty = focusedCertainty(edge);
  const readiness = focusedReadiness(edge);
  const reason = edge.reason ? " · " + edge.reason : "";
  const evidence = edge.certainty === "confirmed" ? "" :
    '<span class="focus-edge-evidence">根拠 ' + esc(edge.source) + esc(reason) + '</span>';
  const state = '<span class="focus-relation-state ' + esc(edge.certainty) + '">' + esc(certainty) +
    (readiness ? " · " + esc(readiness) : "") + '</span>';
  if (!neighbor) {
    const missing = before ? "先行タスク未特定" : "後続タスク未特定";
    return '<li class="focus-relation-item focus-relation-unmapped"><span class="focus-related-identity">' +
      missing + '</span>' + state + evidence + '</li>';
  }
  const accessible = [before ? "先行タスク" : "後続タスク", taskLabelText(neighbor, catalog), certainty, readiness, edge.source, edge.reason]
    .filter(Boolean).join("、");
  if (catalog.visibleIds && !catalog.visibleIds.has(neighbor.id)) {
    return '<li class="focus-relation-item focus-relation-outside">' + taskLabelHTML(neighbor, catalog) + state + evidence + '</li>';
  }
  const focusKey = "focused-related-" + direction + ":" + neighbor.id;
  return '<li class="focus-relation-item"><button class="focus-related" type="button" data-focus-task="' +
    esc(neighbor.id) + '" data-focus-key="' + esc(focusKey) + '" aria-label="' + esc(accessible) + '">' +
    '<span class="focus-related-copy">' + taskLabelHTML(neighbor, catalog) + '</span>' + state + evidence +
    '</button></li>';
}

function focusedRelationGroup(direction, edges, task, catalog) {
  const before = direction === "before";
  const label = before ? "先行" : "後続";
  let items = edges.map(edge => focusedRelationItem(edge, direction, catalog)).join("");
  if (!items) {
    const empty = task.edgesKnown ? (before ? "先行タスクはありません" : "後続タスクはありません") :
      (before ? "先行関係は未確認です" : "後続関係は未確認です");
    items = '<li class="focus-relation-item focus-relation-empty">' + empty + '</li>';
  }
  const coverage = !task.edgesKnown && edges.length
    ? '<p class="focus-coverage">依存関係の全体は未確認です。</p>' : "";
  const outside = catalog.visibleIds ? edges.filter(edge => {
    const id = before ? edge.from : edge.to;
    return catalog.byId.has(id) && !catalog.visibleIds.has(id);
  }).length : 0;
  const hint = outside ? '<p class="focus-coverage">' + label + ' ' + outside + ' 件が条件外です。漏斗で条件を解除できます。</p>' : "";
  const key = "focus-" + direction + "-heading";
  return '<section class="focus-relation-group" aria-labelledby="' + key + '"><h3 id="' + key + '">' +
    label + '</h3><ul class="focus-relation-list">' + items + '</ul>' + hint + coverage + '</section>';
}

function focusedReviewRow(record, now, catalog) {
  if (!record) return '<li class="focus-pr focus-history-empty">PRの記録はありません</li>';
  const repository = repositoryName(catalog?.repos?.get(record.repositoryId), catalog);
  const ci = record.ci || actionLabel({status:record.ciStatus});
  return '<li class="focus-pr focus-history-row"><span class="focus-history-kind">PR</span>' +
    '<span class="focus-history-repository">' + esc(repository) + '</span>' +
    '<strong class="focus-history-identity">PR ' + esc(record.pr) + '</strong>' +
    '<span class="focus-history-status">' + esc(ci) + '</span>' +
    '<span class="focus-history-time">' + observed(record.observedAt, now) + '</span></li>';
}

function focusedActionRow(record, now, catalog) {
  if (!record) return '<li class="focus-ci focus-history-empty">CIの記録はありません</li>';
  const repository = repositoryName(catalog?.repos?.get(record.repositoryId), catalog);
  const check = [record.source || "GitHub Actions", record.checkName || record.check || "CI チェック"].join(" · ");
  return '<li class="focus-ci focus-history-row"><span class="focus-history-kind">CI</span>' +
    '<span class="focus-history-repository">' + esc(repository) + '</span>' +
    '<strong class="focus-history-identity">' + esc(check) + '</strong>' +
    '<span class="focus-history-status">' + esc(actionLabel(record)) + '</span>' +
    '<span class="focus-history-time">' + observed(record.observedAt, now) + '</span></li>';
}

/** Render only the focused task's direct relationships and latest PR/CI observations. */
export function focusedTaskHTML(selected, frame, catalog) {
  if (!selected) return '<p class="focus-empty">タスクを選択すると、依存関係とPR・CIを表示します。</p>';
  if (!frame || typeof frame !== "object") {
    return '<p class="path-empty graph-invalid" data-graph-error="renderer-or-frame">依存関係を安全に表示できません。データの整合性を確認してください。</p>';
  }
  const graph = buildPrerequisiteGraph(catalog, selected);
  const {review:latestPR, actions:latestCI, ciRecords} = readTask(frame, selected);
  const relations = graph.ok
    ? focusedRelationGroup("before", graph.before, graph.selected, catalog) +
      focusedRelationGroup("after", graph.after, graph.selected, catalog)
    : '<p class="path-empty graph-invalid" data-graph-error="' + esc(graph.code) +
      '">依存関係を安全に表示できません。データの整合性を確認してください。</p>';
  return '<section class="focused-task-panel" aria-label="選択中タスクの関連情報">' +
    ciRecords.map(ci => evidenceHTML(ci, frame.now)).join("") +
    '<div class="focus-relations" aria-label="直接の依存関係">' + relations + '</div>' +
    '<section class="focus-history" aria-label="PR・CIの履歴"><h3>PR・CIの履歴</h3><ul class="focus-history-list">' +
    focusedReviewRow(latestPR, frame.now, catalog) + focusedActionRow(latestCI, frame.now, catalog) +
    '</ul></section></section>';
}

function datum(label, value) {
  return '<div><dt>' + label + '</dt><dd>' + value + '</dd></div>';
}

function technicalFields(run) {
  const fields = [
    datum("提供元", esc(providerLabel(run.provider))),
    datum("ツール", esc(run.tool || "未確認")),
    datum("セッション", esc(run.sessionId || "未登録")),
    datum("実行キー", esc(run.runKey || run.runId)),
  ];
  if (run.parentAlias) fields.push(datum("親エージェント", esc(run.parentAlias)));
  return '<dl>' + fields.join("") + '</dl>';
}

function runDisclosure(run, key) {
  return '<details class="technical-details" data-detail-key="' + esc(key) +
    '"><summary data-focus-key="' + esc(key + ":summary") + '">実行の詳細</summary>' + technicalFields(run) + '</details>';
}

function selectedRunDetails(run, task, now) {
  const key = "task:" + task.id + ":run:" + stableRunToken(task, run);
  return '<article class="run-detail"><div class="run-detail-head"><strong>' +
    esc(run.alias || providerLabel(run.provider)) + '</strong><span class="run-state">' + runStatus(run) +
    '</span></div><dl class="run-facts">' +
    datum("段階", esc(phase(run))) + datum("実行先", esc(location(run))) +
    datum("鮮度", freshness(run)) + datum("接続", connection(run)) +
    '</dl><p class="run-last-seen">最終観測 ' + observed(run.observedAt, now) + '</p>' +
    runDisclosure(run, key + ":technical") + '</article>';
}

function selectedTechnicalDetails(task) {
  const branch = typeof task.gitBranch === "string" ? task.gitBranch.trim() : "";
  if (!branch) return "";
  const key = "task:" + task.id + ":technical";
  return '<details class="technical-details task-technical" data-detail-key="' + esc(key) + '"><summary data-focus-key="' +
    esc(key + ":summary") + '">Git ブランチ</summary><dl><div><dt>ブランチ名</dt><dd>' + esc(branch) +
    '</dd></div></dl></details>';
}

function previewRun(run) {
  const stale = run.freshness === "fresh" ? "" : esc(freshness(run)) + " · ";
  const approval = run.status === "waiting-approval" && run.freshness === "fresh" ? " · 承認待ち" : "";
  return '<p class="preview-run">' + stale + '<strong>' + esc(run.alias || providerLabel(run.provider)) +
    '</strong> · ' + esc(phase(run)) + ' · ' + esc(location(run)) + approval + '</p>';
}

function selectedHead(task, frame, catalog, includeIdentity) {
  const {activity} = readTask(frame, task);
  const decision = catalog.decisions?.get(task.id);
  const action = decision ? '<section class="detail-section"><h3>人の判断</h3><p>' + esc(decision.question) +
    '</p><p>' + esc(decision.nextAction) + '</p></section>' : "";
  return '<article class="selected-node" data-detail-key="task:' + esc(task.id) + ':selected" data-focus-key="selected-node:' +
    esc(task.id) + '" tabindex="-1">' + (includeIdentity ? taskLabelHTML(task, catalog) : action) +
    '<div class="node-line"><span class="field-label">作業の観測</span>' + status(activity.kind) + '</div>';
}

function selectedNodeHTML(task, frame, catalog, compact) {
  const {activity} = readTask(frame, task);
  const runs = activity.runs || [];
  const head = selectedHead(task, frame, catalog, true);
  if (compact) {
    const firstRun = runs[0] ? previewRun(runs[0]) : "";
    const moreRuns = runs.length > 1 ? '<span class="preview-run-count">ほか' + (runs.length - 1) + '件</span>' : "";
    const plan = !runs.length && activity.plan ? '<p class="preview-plan">' + esc(planLabel(activity.plan)) +
      ' · ' + esc(activity.plan.phase || "段階未確認") + '</p>' : "";
    return head + '<div class="task-summary">' + firstRun + moreRuns + plan + '</div></article>';
  }
  return head + selectedFactsHTML(task, frame) + '</article>';
}

function selectedFactsHTML(task, frame) {
  const {activity, ciRecords, review:latestPR, actions} = readTask(frame, task);
  const runs = activity.runs;
  const runDetails = runs.map(run => selectedRunDetails(run, task, frame.now));
  const plan = activity.plan ? '<section class="detail-section plan-detail" data-detail-key="task:' + esc(task.id) + ':plan"><h3>予定</h3>' +
    (activity.plan.phase ? '<p>' + esc(activity.plan.phase) + '</p>' : '<p>予定あり</p>') +
    (Number.isFinite(activity.plan.observedAt) ? '<span class="plan-observed">計画の更新 ' +
      observed(activity.plan.observedAt, frame.now) + '</span>' : '') + '</section>' :
    '<section class="detail-section plan-detail" data-detail-key="task:' + esc(task.id) + ':plan"><h3>予定</h3><p class="detail-empty">予定の記録はありません。</p></section>';
  const pr = '<section class="detail-section pr-history" data-detail-key="task:' + esc(task.id) + ':pr-history"><h3>PR・CI の過去の観測</h3>' +
    (latestPR ? reviewHTML(latestPR, frame.now) : '<p class="detail-empty">PRの記録はありません。</p>') +
    historyCILine(actions, frame.now) + '</section>';
  const shownRuns = '<section class="detail-section" data-detail-key="task:' + esc(task.id) + ':runs"><h3>実行状況</h3>' +
    (runDetails.join("") || '<p class="detail-empty">進行中の実行記録はありません。</p>') + '</section>';
  return '<div class="task-summary"><span class="task-summary-count">試行 ' + runs.length + ' 件</span></div>' +
    shownRuns + plan + ciRecords.map(ci => evidenceHTML(ci, frame.now, Infinity)).join("") + pr + selectedTechnicalDetails(task) +
    '<p class="provenance">出典　合成カタログ・合成観測</p>';
}

export function pathHTML(selected, frame, catalog, compact = false) {
  return renderPath(selected, frame, catalog, compact, task => selectedNodeHTML(task, frame, catalog, compact));
}

export function taskDetailHTML(selected, frame, catalog) {
  return renderDetailPath(selected, frame, catalog,
    task => selectedHead(task, frame, catalog, false) + '</article>', selectedFactsHTML);
}

function stableRunToken(task, run) {
  const source = String(run.runKey || run.runId || run.sessionId || run.alias || "unknown");
  const value = task.id + "\u0000" + source;
  let first = 2166136261;
  let second = 2246822519;
  for (let index = 0; index < value.length; index++) {
    const code = value.charCodeAt(index);
    first = Math.imul(first ^ code, 16777619);
    second = Math.imul(second ^ code, 3266489917);
  }
  return (first >>> 0).toString(16).padStart(8, "0") + (second >>> 0).toString(16).padStart(8, "0");
}

function agentProgress(checkpoints) {
  if (!Array.isArray(checkpoints) || !checkpoints.length || !checkpoints.every(point =>
    typeof point?.label === "string" && point.label.trim() &&
    ["done", "current", "pending"].includes(point.state)) ||
    checkpoints.filter(point => point.state === "current").length > 1) {
    return '<div class="agent-progress"><div class="agent-track" aria-hidden="true"><span></span></div>' +
      '<p>進捗未記録</p></div>';
  }
  const done = checkpoints.filter(point => point.state === "done").length;
  const segments = checkpoints.map(point => '<span data-step-state="' + point.state + '"></span>').join("");
  const steps = checkpoints.map(point => {
    const current = point.state === "current";
    const label = {done:"完了", current:"現在", pending:"未完了"}[point.state];
    return '<li' + (current ? ' aria-current="step"' : '') + '>' + esc(point.label) +
      ' <span class="agent-step-status">' + label + '</span></li>';
  }).join("");
  return '<div class="agent-progress"><div class="agent-track" role="progressbar" aria-label="チェックポイントの進捗"' +
    ' aria-valuemin="0" aria-valuemax="' + checkpoints.length + '" aria-valuenow="' + done +
    '" aria-valuetext="' + checkpoints.length + '件中' + done + '件完了">' + segments +
    '</div><ol class="agent-checkpoints" role="list">' + steps + '</ol></div>';
}

function agentRow(run, task, now, evidence) {
  const key = "agent:" + task.id + ":" + stableRunToken(task, run);
  const identity = (evidence?.vendor?.trim() || "ベンダー未記録") + " / " +
    (evidence?.model?.trim() || "モデル未記録") + " @" + location(run);
  const detail = [
    datum("ツール", esc(run.tool || "未確認")),
    datum("最終観測", observed(run.observedAt, now)),
    datum("セッション", esc(run.sessionId || "未登録")),
    datum("実行キー", esc(run.runKey || run.runId)),
  ];
  if (run.parentAlias) detail.push(datum("親エージェント", esc(run.parentAlias)));
  return '<div class="agent-entry agent-row"><strong class="agent-identity">' + esc(identity) + '</strong>' +
    '<dl class="agent-facts">' + datum("実行状態", runStatus(run)) + datum("接続状況", connection(run)) +
    datum("鮮度", freshness(run)) + datum("役割", esc(evidence?.role?.trim() || "未記録")) + '</dl>' +
    agentProgress(evidence?.checkpoints) +
    '<details data-detail-key="' + esc(key) + '"><summary data-focus-key="' + esc(key + ":summary") +
    '">実行の詳細</summary><dl class="agent-expanded">' + detail.join("") + '</dl></details></div>';
}

export function agentMapHTML(scoped, frame, catalog, matchedRuns) {
  const groups = [];
  for (const task of scoped) {
    const {activity} = readTask(frame, task);
    const runs = matchedRuns?.get(task.id) ?? activity.runs;
    if (!runs.length) continue;
    const taskButtonKey = "agent-map-task:" + task.id;
    groups.push('<article class="agent-task-group" data-task-id="' + esc(task.id) + '"><header class="agent-task-head">' +
      '<div class="agent-task-heading">' + taskLabelHTML(task, catalog) + '</div><button type="button" class="agent-task-focus" data-focus-task="' + esc(task.id) +
      '" data-focus-key="' + esc(taskButtonKey) + '">タスクを開く</button></header><div class="agent-run-list">' +
      runs.map(run => agentRow(run, task, frame.now, frame.agentCardEvidence?.get(run.runKey))).join("") +
      '</div></article>');
  }
  if (!groups.length) return '<section class="agent-map"><p class="agent-empty">登録済みの実行はありません。</p></section>';
  return '<section class="agent-map" aria-label="エージェント実行マップ">' + groups.join("") + '</section>';
}

function historyCILine(record, now) {
  if (!record) return "";
  const source = record.source || "GitHub Actions";
  const check = record.checkName || record.check || "CIチェック";
  const pr = record.pr ? 'PR ' + esc(record.pr) + ' · ' : '';
  return '<p class="history-ci-line">' + pr + esc(source) + ' · ' +
    esc(check) + ' · ' + esc(actionLabel(record)) + ' · ' + observed(record.observedAt, now) + '</p>';
}

function historyPRLine(record, now) {
  if (!record) return "";
  const ci = (record.ci || actionLabel({status:record.ciStatus})).replace(/^CI\s+/i, "");
  return '<p class="history-pr-line">PR ' + esc(record.pr) +
    ' · CI ' + esc(ci) + ' · ' + observed(record.observedAt, now) + '</p>';
}

const reviewDecision = {approved:"承認", changes:"変更依頼", excluded:"適用除外", unknown:"未確認"};

export function historyHTML(tasks, frame, catalog = demoCatalog, filters = {}, detailHref) {
  if (catalog instanceof Map) catalog = {...demoCatalog, repos:catalog};
  const groups = new Map();
  const unbound = [];
  const taskLink = task => {
    const label = taskLabelHTML(task, catalog);
    return detailHref ? '<a class="history-task" data-focus-key="pr-task:' + esc(task.id) +
      '" data-focus-task="' + esc(task.id) + '" href="' + esc(detailHref(task)) + '">' + label + '</a>'
      : '<div class="history-task">' + label + '</div>';
  };
  const past = (html, key) => html ? '<details class="history-observations" data-detail-key="observations:' +
    esc(key) + '"><summary data-focus-key="observations:' + esc(key) + ':summary">過去の観測</summary>' + html + '</details>' : "";
  for (const task of tasks) {
    const {actions, review} = readTask(frame, task);
    const records = matchingCI(task, frame, filters);
    const observations = [review, actions].filter(record => record?.repositoryId === task.repositoryId);
    const observationHTML = record => record === review ? historyPRLine(record, frame.now) : historyCILine(record, frame.now);
    const unmatched = observations.filter(record => !records.some(ci => ci.pr !== null && record.pr === "#" + ci.pr));
    if (unmatched.length && (records.some(ci => ci.pr === null) || (!filters.ci && !filters.review && !filters.remediation))) {
      unbound.push('<article class="history-row" data-task-id="' + esc(task.id) + '">' + taskLink(task) +
        '<p>評価対象 PR 未確認</p>' + past(unmatched.map(observationHTML).join(""), task.id + ":unbound") + '</article>');
    }
    for (const ci of records) {
      if (ci.pr === null) continue;
      const key = JSON.stringify([task.repositoryId, ci.pr, ci.revision, ci.sha]);
      if (!groups.has(key)) groups.set(key, {task, pr:ci.pr, records:new Map(), linked:new Map(), observations:new Set()});
      const group = groups.get(key);
      group.linked.set(task.id, task);
      const signature = JSON.stringify(ci);
      const content = evidenceDetailsHTML(ci, frame.now);
      const summary = evidenceSummaryHTML(ci);
      const token = esc(key + ":" + ci.workflow + ":" + task.id);
      group.records.set(signature, (content
        ? '<details data-detail-key="ci:' + token + '"><summary data-focus-key="ci:' + token + ':summary">' +
          summary + '</summary>' + content + '</details>' : '<p>' + summary + '</p>') +
        '<p>レビュー判断　' + reviewDecision[ci.decision ?? "unknown"] + '</p>');
      for (const record of observations) if (record.pr === "#" + ci.pr) group.observations.add(observationHTML(record));
    }
  }
  const rows = [...groups].map(([key, group]) => '<article class="history-row" data-task-id="' + esc(group.task.id) + '">' +
    '<section class="history-current ci-evidence"><h3>' + esc(repositoryName(catalog.repos.get(group.task.repositoryId), catalog)) +
    ' · PR #' + group.pr + '</h3>' + [...group.records.values()].join("") + [...group.linked.values()].map(taskLink).join("") +
    '</section>' + past([...group.observations].join(""), key) + '</article>');
  return {count:rows.length, unbound:unbound.length, html:[...rows, ...unbound].join("") ||
    '<p class="empty">この範囲にPR・CIの記録はありません。</p>'};
}
