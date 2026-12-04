import { buildPrerequisiteGraph } from "../domain/graph.mjs";

const esc = value => String(value).replace(/[&<>"']/g, char => ({
  "&": "&amp;",
  "<": "&lt;",
  ">": "&gt;",
  '"': "&quot;",
  "'": "&#39;",
})[char]);

function taskIdentity(task, catalog) {
  const repository = catalog.repos?.get(task.repositoryId)?.name || task.repositoryId || "リポジトリ不明";
  return repository + " / " + task.code;
}

function edgeState(edge) {
  if (edge.certainty !== "confirmed") return "充足不明";
  if (edge.satisfied === true) return "充足";
  if (edge.satisfied === false) return "未完了";
  return "充足不明";
}

function certaintyLabel(certainty) {
  if (certainty === "confirmed") return "関係確定";
  if (certainty === "candidate") return "候補";
  return "関係未確認";
}

function countLabel(direction, counts) {
  if (counts.confirmed < 2) return "";
  const label = direction === "before" ? counts.confirmed + "件が合流" : counts.confirmed + "件に分岐";
  const unknown = counts.readinessUnknown ? " · 充足不明 " + counts.readinessUnknown + "件" : "";
  return '<p class="path-counts"><span class="path-count">' + label + " · " + counts.satisfied + "/" +
    counts.confirmed + "充足" + unknown + "</span></p>";
}

function noRoute(direction, task) {
  const label = direction === "before" ? "前の作業" : "後続";
  if (!task.edgesKnown) {
    return '<p class="path-empty">' + label + "の依存関係は未確認です。</p>";
  }
  return '<p class="path-empty">' + (direction === "before" ? "登録された先行タスクなし" :
    "登録された後続タスクなし") + "</p>";
}

function related(edge, direction, catalog) {
  const neighborId = direction === "before" ? edge.from : edge.to;
  const neighbor = neighborId === null ? null : catalog.byId.get(neighborId);
  const certainty = '<span class="certainty-state ' + edge.certainty + '">' + certaintyLabel(edge.certainty) + "</span>";
  const state = '<span class="edge-state ' + edge.certainty + '">' + edgeState(edge) + "</span>";
  const title = neighbor ? esc(neighbor.title) : "参照先不明";
  const code = neighbor ? esc(taskIdentity(neighbor, catalog)) : "タスクID未特定";
  const reason = edge.reason ? ' · ' + esc(edge.reason) : "";
  const evidence = '<span class="provenance"><strong>根拠:</strong> ' + esc(edge.source) + reason + "</span>";
  const content = '<span class="node-line"><span class="node-code">' + code + "</span>" + certainty + state +
    "</span><strong>" + title + "</strong>" + evidence;
  if (!neighbor) return '<div class="neighbor neighbor-unmapped">' + content + "</div>";
  const focusKey = "prerequisite-" + direction + "-" + neighbor.id;
  return '<button class="neighbor neighbor-button" type="button" data-focus-task="' + esc(neighbor.id) +
    '" data-focus-key="' + esc(focusKey) + '" aria-label="' + esc("依存関係の" +
    (direction === "before" ? "前の作業" : "後続") + "、" + taskIdentity(neighbor, catalog) + "を選択") + '">' +
    content + "</button>";
}

function stage(cls, label, content) {
  return '<li class="stage ' + cls + '"><span class="stage-label">' + label +
    '</span><div class="stage-content">' + content + "</div></li>";
}

function failClosed(code) {
  return '<p class="path-empty graph-invalid" data-graph-error="' + esc(code) +
    '">依存関係を安全に表示できません。データの整合性を確認してください。</p>';
}

function unavailablePath(code, selectedMarkup) {
  const warning = failClosed(code);
  return '<ol class="path">' + stage("before", "前の作業", warning) +
    stage("current", "選択中", selectedMarkup) +
    stage("after", "後続", '<p class="path-empty graph-invalid">依存関係を検証できないため表示しません。</p>') +
    "</ol>";
}

function neighborStage(direction, edges, counts, task, catalog) {
  const count = countLabel(direction, counts);
  const routes = edges.map(edge => related(edge, direction, catalog)).join("");
  const empty = routes ? "" : noRoute(direction, task);
  const coverage = task.edgesKnown || !routes ? "" : '<p class="path-empty">依存関係の全体は未確認です。</p>';
  return count + routes + empty + coverage;
}

/** Render direct prerequisite routes around a selected task. */
export function pathHTML(selected, frame, catalog, compact = false, renderSelected) {
  if (!selected) return '<p class="empty">対象タスクはありません。</p>';
  if (typeof renderSelected !== "function") return failClosed("selected-renderer");
  if (!frame || typeof frame !== "object") return failClosed("renderer-or-frame");
  const selectedMarkup = renderSelected(selected, frame, catalog, compact);
  if (typeof selectedMarkup !== "string" || !selectedMarkup.trim()) return failClosed("selected-renderer");
  const graph = buildPrerequisiteGraph(catalog, selected);
  if (!graph.ok) return unavailablePath(graph.code, selectedMarkup);
  const before = neighborStage("before", graph.before, graph.counts.before, graph.selected, catalog);
  const after = neighborStage("after", graph.after, graph.counts.after, graph.selected, catalog);
  return '<ol class="path">' + stage("before", "前の作業", before) +
    stage("current", "選択中", selectedMarkup) + stage("after", "後続", after) + "</ol>";
}

/** Render a task-first detail page while keeping relationship data fail-closed. */
export function detailPathHTML(selected, frame, catalog, renderSelected) {
  if (!selected) return '<p class="empty">対象タスクはありません。</p>';
  if (typeof renderSelected !== "function") return failClosed("selected-renderer");
  if (!frame || typeof frame !== "object") return failClosed("renderer-or-frame");
  const selectedMarkup = renderSelected(selected, frame, catalog, false);
  if (typeof selectedMarkup !== "string" || !selectedMarkup.trim()) return failClosed("selected-renderer");
  const current = '<section class="task-current" aria-label="選択中のタスク">' + selectedMarkup + "</section>";
  const graph = buildPrerequisiteGraph(catalog, selected);
  if (!graph.ok) return current + '<section class="detail-section relationship-section"><h2>依存関係</h2>' +
    failClosed(graph.code) + '<p class="path-empty graph-invalid">依存関係を検証できないため、先行・後続タスクを表示しません。</p></section>';
  const before = '<section class="detail-section relationship-section"><h2>先行タスク</h2>' +
    neighborStage("before", graph.before, graph.counts.before, graph.selected, catalog) + "</section>";
  const after = '<section class="detail-section relationship-section"><h2>後続タスク</h2>' +
    neighborStage("after", graph.after, graph.counts.after, graph.selected, catalog) + "</section>";
  return current + before + after;
}
