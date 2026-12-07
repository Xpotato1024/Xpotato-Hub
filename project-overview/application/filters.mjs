import {filterId, matches, matchesScope, NONE, ownerName, projectFilterId, repositoryName, scopeFields, UNKNOWN} from "./task-scope.mjs";
import {readTask} from "./progress.mjs";
import {buildPrerequisiteGraph} from "../domain/graph.mjs";

const activity = {active:"作業中", approval:"承認待ち", waiting:"予定", stale:"更新途絶", unknown:"不明"};
const ci = {running:"検証中", queued:"待機中", success:"成功", failure:"失敗", required:"必須チェック待ち",
  excluded:"対象外", unknown:"未確認", stale:"更新途絶", timed_out:"タイムアウト", cancelled:"中止", neutral:"中立", skipped:"スキップあり"};
const fixed = (label, options) => [label, Object.entries(options).map(([id, name]) => ({id, name}))];
const attemptFields = [
  ["run", ...fixed("実行状態", {active:"実行中", "waiting-approval":"承認待ち"})],
  ["connection", ...fixed("接続", {connected:"接続中", disconnected:"切断", unknown:"接続不明"})],
  ["freshness", ...fixed("観測の鮮度", {fresh:"更新あり", disconnected:"接続途絶", expired:"更新途絶", "awaiting-heartbeat":"再接続後の更新待ち"})],
  ["role", "役割"], ["model", "モデル"], ["location", "実行先"],
];
const fields = {
  overview:[["activity", ...fixed("作業の観測", activity)],
    ["certainty", ...fixed("依存関係", {confirmed:"確定", candidate:"候補", unknown:"関係未確認", none:"関係なし"})],
    ["readiness", ...fixed("確定した依存関係の充足", {satisfied:"充足", unsatisfied:"未充足", unknown:"充足不明"})]],
  progress:[["activity", ...fixed("作業の観測", activity)], ...attemptFields, ["ci", ...fixed("CI", ci)]],
  history:[["ci", ...fixed("CI", ci)],
    ["review", ...fixed("レビュー判断", {approved:"承認", changes:"変更依頼", excluded:"適用除外", unknown:"未確認"})],
    ["remediation", ...fixed("CI 失敗への対応", {started:"開始済み", unstarted:"開始記録なし", unknown:"未確認", excluded:"適用外"})]],
  attention:[["decision", ...fixed("判断の種類", {review:"レビュー", handoff:"引き継ぎ"})],
    ["decisionStatus", ...fixed("判断の処理状況", {pending:"判断待ち", resolved:"処理済み"})]],
  search:[["activity", ...fixed("作業の観測", activity)], ["human", ...fixed("人の判断", {yes:"判断事項あり", no:"判断事項なし"})]],
  projects:[],
};
const scopeNames = {owner:"所有者", repository:"リポジトリ", project:"プロジェクト"};
const absentNames = {repository:"リポジトリなし", project:"プロジェクト未所属"};
const available = [...new Set([...scopeFields, ...Object.values(fields).flatMap(items => items.map(([id]) => id))])];
const unique = values => [...new Set(values)];

export function readFilters(query) {
  return Object.fromEntries(available.flatMap(id => {
    const values = query.getAll(id);
    return values.length ? [[id, unique(values.filter(Boolean))]] : [];
  }));
}

export function writeFilters(params, filters) {
  params.set("f", "1");
  params.set("source", "demo");
  for (const id of available) {
    const values = filters[id];
    if (values) for (const value of values.length ? values : [""]) params.append(id, value);
  }
  return params;
}

export const commonFilters = filters => Object.fromEntries(scopeFields.filter(id => filters[id] !== undefined)
  .map(id => [id, filters[id]]));

export function legacyFilters(project, projects) {
  if (project === "*") return {};
  return {project:project.split(",").filter(Boolean).map(id => {
    const record = projects.find(project => project.id === id);
    return record ? projectFilterId(record) : "~legacy:" + encodeURIComponent(id);
  })};
}

const observedValue = value => value ? filterId(value) : UNKNOWN;
function runValues(run, frame) {
  const evidence = frame.agentCardEvidence?.get(run.runKey);
  return {run:run.status, connection:run.connection, freshness:run.freshness,
    role:observedValue(evidence?.role), model:observedValue(evidence?.model), location:observedValue(run.location)};
}

export function matchingRuns(task, frame, filters) {
  return readTask(frame, task).activity.runs.filter(run => Object.entries(runValues(run, frame))
    .every(([field, value]) => matches(filters[field], value)));
}

export function matchingCI(task, frame, filters) {
  return readTask(frame, task).ciRecords.filter(record => {
    return matches(filters.ci, record.status) && matches(filters.review, record.decision) &&
      matches(filters.remediation, record.remediation ?? (record.status === "unknown" || record.status === "stale" ? "unknown" : "excluded"));
  });
}

function matchDependencies(task, catalog, filters) {
  if (!filters.certainty && !filters.readiness) return true;
  const graph = buildPrerequisiteGraph(catalog, task);
  const edges = graph.ok ? [...graph.before, ...graph.after] : [];
  if (!edges.length) return filters.readiness === undefined &&
    matches(filters.certainty, graph.ok && task.edgesKnown ? "none" : "unknown");
  return edges.some(edge => matches(filters.certainty, edge.certainty) &&
    (filters.readiness === undefined || (edge.certainty === "confirmed" &&
      matches(filters.readiness, edge.satisfied === true ? "satisfied" : edge.satisfied === false ? "unsatisfied" : "unknown"))));
}

export function filteredTasks(tasks, catalog, frame, view, filters) {
  const requireAttempt = view === "progress" && attemptFields.some(([id]) => filters[id] !== undefined);
  return tasks.filter(task => {
    if (!matchesScope(task, catalog, filters)) return false;
    const facts = readTask(frame, task);
    const decision = catalog.decisions.get(task.id);
    if (["overview", "progress", "search"].includes(view) && !matches(filters.activity, facts.activity.kind)) return false;
    if (view === "overview") return matchDependencies(task, catalog, filters);
    if (view === "progress") return (!requireAttempt || matchingRuns(task, frame, filters).length > 0) &&
      (filters.ci === undefined || matchingCI(task, frame, {ci:filters.ci}).length > 0);
    if (view === "history") return matchingCI(task, frame, filters).length > 0;
    if (view === "attention") return decision && matches(filters.decision, decision.kind) && matches(filters.decisionStatus, decision.status);
    if (view === "search") return matches(filters.human, decision ? "yes" : "no");
    return true;
  });
}

export function filterGroups(catalog, frame, view) {
  const option = (id, name) => ({id, name});
  const scopes = {
    owner:[...catalog.owners.values()].map(owner => option(filterId(owner.id),
      owner.name + (owner.kind === "organization" ? "（組織）" : owner.kind === "person" ? "（個人）" : ""))),
    repository:[...catalog.repos.values()].map(repo => option(filterId(repo.id), repositoryName(repo, catalog))),
    project:[...catalog.projectsById.values()].map(project => {
      const prefix = ownerName(catalog.owners.get(project.ownerId)) + " / ";
      return {...option(projectFilterId(project), prefix + project.name), project, prefix};
    }),
  };
  const scope = scopeFields.map(id => ({id, label:scopeNames[id], options:[...scopes[id],
    ...(absentNames[id] ? [option(NONE, absentNames[id])] : []), option(UNKNOWN, scopeNames[id] + "不明")]}));
  const runs = view === "progress" ? [...catalog.byId.values()].flatMap(task => readTask(frame, task).activity.runs) : [];
  const local = fields[view].map(([id, label, options]) => ({id, label, options:options ??
    unique(runs.map(run => runValues(run, frame)[id])).map(value => option(value,
      value === UNKNOWN ? "不明" : value.startsWith("~id:") ? value.slice(4) : value))}));
  const note = ["overview", "progress", "search"].includes(view) ?
    "業務上のタスク状態はこの合成データでは利用できません。" : undefined;
  return {scope, local, note};
}

export function filterSummary(groups, filters) {
  const fields = [...groups.scope, ...groups.local];
  const summary = fields.flatMap(({id, label, options}) => {
    const values = filters[id];
    if (!values) return [];
    const labels = values.map(value => options.find(option => option.id === value)?.name ?? "利用できない選択 (" + value + ")");
    return [label + " " + (labels.join(" または ") || "選択なし")];
  });
  const ignored = Object.keys(filters).filter(id => !fields.some(field => field.id === id));
  if (ignored.length) summary.push("この画面では適用外の条件 " + ignored.length + " 件");
  return summary.join(" · ") || "すべての対象";
}

export const hasEmptySelection = (groups, filters) => [...groups.scope, ...groups.local].some(({id}) => filters[id]?.length === 0);
