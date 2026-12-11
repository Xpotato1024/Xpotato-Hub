import {esc} from "./project-label.mjs";
import {agentTrialCardHTML, evidenceHTML, icon, trialMarkersHTML} from "./views.mjs";
import {agentCheckpointsHTML} from "./agent-checkpoints.mjs";

/**
 * 絞り込み済みのタスクを渡す。taskIdentity は表示や並び順に依存しない一意なキーを返す。
 * renderTaskLabel は操作要素を含まない所属・タスク名の共通表示 HTML を返す。
 * runsForTask は対象タスクに属する順序付きの {run, evidence} 配列を返す。
 * taskDetailHref を渡す場合は、画面側で生成したタスク詳細 URL を返す。
 */
export function taskProgressHTML(tasks, {
  now, taskIdentity = task => task.id, renderTaskLabel, runsForTask, ciForTask, taskDetailHref,
  capabilities = {},
}) {
  const groups = [];
  const seen = new Set();
  for (const task of tasks) {
    const taskId = String(taskIdentity(task));
    if (seen.has(taskId)) continue;
    seen.add(taskId);
    const entries = runsForTask(task) ?? [];
    const checkpoints = entries.map(({run, evidence}) => agentCheckpointsHTML(evidence?.checkpoints, run, {compact:true})).filter(Boolean);
    const key = "task-progress:" + taskId;
    const href = taskDetailHref?.(task);
    const link = href ? '<a class="agent-task-focus" href="' + esc(href) +
      '" data-focus-key="' + esc(key + ":link") + '" data-focus-task="' + esc(taskId) +
      '" aria-label="タスク詳細を開く: ' + esc(task.title) + '">' + icon("taskDetail") + '</a>' : '';
    const cards = entries.length
      ? '<div class="agent-run-list">' + entries.map(({run, evidence}) =>
        agentTrialCardHTML(run, taskId, now, evidence)).join("") + '</div>'
      : '<p class="agent-empty">' + (capabilities.runs === false ? "実行の記録は未接続。実行状況は未確認です。" :
        "実行の記録はありません。") + '</p>';
    const ci = capabilities.ci === false ? '<p class="agent-empty">PR・CI の評価記録は未接続です。</p>' :
      (ciForTask?.(task) ?? []).map(record => evidenceHTML(record, now, key)).join("");

    groups.push('<div class="task-progress-item">' + link + '<details class="agent-task-group" data-task-id="' + esc(taskId) +
      '" data-detail-key="' + esc(key) + '"><summary class="task-progress-summary" data-focus-key="' +
      esc(key + ":summary") + '">' + icon("chevron") + '<span class="agent-task-heading">' +
      renderTaskLabel(task) + (task.ledgerStatus ? '<span class="ledger-status">台帳上の状態　' +
        esc(task.ledgerStatus) + '</span>' : '') +
      (capabilities.runs === false ? '<span class="trial-markers" role="img" aria-label="実行状況は未確認">' +
        '<span class="trial-marker trial-marker-empty">' + icon("unknown") + '</span></span>' :
        trialMarkersHTML(entries)) + (checkpoints.length ? '<span class="task-compact-checkpoints">' +
        checkpoints.join("") + '</span>' : '') + '</span></summary>' +
      '<div class="task-progress-body">' + cards + ci + '</div></details></div>');
  }
  return '<section class="agent-map task-progress" aria-label="進捗">' +
    (groups.join("") || '<p class="agent-empty">この範囲にタスクはありません。</p>') + '</section>';
}
