import { mountHubHeader } from '/project/ui/project-filter.mjs';
import { filterId, matches, UNKNOWN } from '/project/application/task-scope.mjs';
import { filterSummary } from '/project/application/filters.mjs';

const get = id => document.getElementById(id);
const status = get('management-status');
const endpoints = get('management-endpoints');
const reload = get('management-reload');
const registrationLabels = { pending: '承認待ち', active: '承認済み', revoked: '失効済み' };
const workLabels = {
  assigned: '開始記録なし', started: '開始記録あり・継続未確認', completed: '完了記録あり',
  reconciled: '運用者が照合済み', expired: '開始期限切れ',
};
const timeFormat = new Intl.DateTimeFormat('ja-JP', {
  dateStyle: 'medium', timeStyle: 'short', timeZone: 'Asia/Tokyo',
});
const paths = {
  runner: 'M3 4h18v12H3z M8 20h8m-4-4v4',
  cpu: 'M6 6h12v12H6z m3 3h6v6H9z M9 3v3m6-3v3m-6 12v3m6-3v3M3 9h3m-3 6h3m12-6h3m-3 6h3',
  memory: 'M3 7h18v10H3z M7 10v4m5-4v4m5-4v4',
  gpu: 'M3 6h17v12H3z M20 10h2m-2 4h2 M8 12a3 3 0 1 0 6 0 3 3 0 1 0-6 0',
  agent: 'M5 8h14v11H5z M12 8V4m-2 0h4 M8 12h1m6 0h1m-7 4h6',
  task: 'M7 4h10l3 3v13H4V4z M8 10h8m-8 4h8',
};
const metrics = [['cpu', 'CPU'], ['memory', 'メモリ'], ['gpu', 'GPU']];

function node(tag, value, className) {
  const element = document.createElement(tag);
  if (value !== undefined) element.textContent = value;
  if (className) element.className = className;
  return element;
}

function icon(name) {
  const holder = node('span', undefined, 'management-icon');
  holder.innerHTML = `<svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor"
    stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false"><path d="${paths[name]}"/></svg>`;
  return holder;
}

function titled(tag, label, symbol) {
  const heading = node(tag);
  heading.append(icon(symbol), node('span', label));
  return heading;
}

const timestamp = value => value === null ? '記録なし' : `${timeFormat.format(value)} JST`;

function resources(values) {
  const list = node('dl', undefined, 'management-resources');
  for (const [key, label] of metrics) {
    const value = values?.[key];
    const measured = Number.isFinite(value) && value >= 0 && value <= 100;
    const item = node('div', undefined, 'management-metric');
    const title = titled('dt', label, key);
    const reading = node('dd', measured ? `${value}%` : '未計測');
    if (measured) {
      const meter = node('meter');
      meter.max = 100;
      meter.value = value;
      meter.setAttribute('aria-label', label);
      reading.append(meter);
    }
    item.append(title, reading);
    list.append(item);
  }
  return list;
}

function workRecord(work, names, simulated) {
  const item = node('li');
  item.append(node('strong', work.id), node('span', names.get(work.projectId) ?? 'プロジェクト不明'),
    node('span', simulated ? '模擬実行中' : workLabels[work.state], 'management-work-state'));
  const dates = [];
  if (work.startedAt !== null) dates.push('開始 ' + timestamp(work.startedAt));
  if (work.completedAt !== null) dates.push('完了 ' + timestamp(work.completedAt));
  if (dates.length) item.append(node('small', dates.join(' · ')));
  return item;
}

function endpointCard(endpoint, names, workEmpty, preview) {
  const card = node('article', undefined, 'management-card');
  const heading = node('header', undefined, 'management-card-heading');
  const identity = node('div');
  identity.append(titled('h2', endpoint.name, 'runner'),
    node('p', `Runner · 最終作業記録 ${timestamp(endpoint.lastActivityAt)}`));
  heading.append(identity, node('span', registrationLabels[endpoint.registration], 'management-registration'));
  card.append(heading, resources(preview ? endpoint.resources : undefined));

  const agent = node('section', undefined, 'management-agent');
  const started = endpoint.work.filter(work => work.state === 'started')
    .reduce((latest, work) => !latest || work.startedAt > latest.startedAt ? work : latest, null);
  const simulated = preview && started && endpoint.simulatedActive === true;
  agent.append(titled('h3', 'エージェント', 'agent'));
  const agentState = simulated ? '模擬稼働中' : '現在の稼働は未確認';
  agent.append(node('p', agentState, simulated ? 'management-running' : undefined));
  if (started) agent.append(node('p', `最終の開始記録 · ${started.id}`));

  const assignments = node('section', undefined, 'management-assignments');
  assignments.append(titled('h3', '割当作業', 'task'));
  if (endpoint.work.length) {
    const list = node('ul', undefined, 'management-work');
    list.append(...endpoint.work.map(work => workRecord(work, names, simulated && work === started)));
    assignments.append(list);
  } else {
    assignments.append(node('p', workEmpty ? '作業条件に選択なし · 該当する割当作業 0 件' : '該当する割当作業 0 件'));
  }
  if (endpoint.workTruncated) assignments.append(node('small', '未完了優先の先頭 6 件から表示'));
  card.append(agent, assignments);
  return card;
}

const fields = ['project', 'endpoint', 'registration', 'workState'];
const projectValue = id => id === 'unclassified' ? UNKNOWN : filterId(id);
let projects = [];
let currentEndpoints = [];
let generation = 0;
let displayed;
let displayedSummary;
let lastHash = location.hash;

function readScope() {
  const params = new URLSearchParams(location.hash.slice(1));
  if (params.get('f') !== '1') {
    const project = params.get('project') ?? '*';
    return project === '*' ? {} : {project:project.split(',').filter(Boolean).map(projectValue)};
  }
  return Object.fromEntries(fields.flatMap(id => params.has(id) ?
    [[id, [...new Set(params.getAll(id).filter(Boolean))]]] : []));
}

function address(selection) {
  const params = new URLSearchParams({f:'1'});
  for (const id of fields) {
    const values = selection[id];
    if (values) for (const value of values.length ? values : ['']) params.append(id, value);
  }
  return '#' + params;
}

function groups() {
  const options = labels => Object.entries(labels).map(([id, name]) => ({id, name}));
  const note = '管理台帳の ID で絞り込みます。概要の所有者・リポジトリ・プロジェクトは照合できません。端末条件は取得した先頭 30 台、記録区分は台帳プロジェクトで絞った各端末の先頭 6 件に適用します。';
  if (!projects.length) return {scope:[], local:[], note};
  return {
    scope:[{id:'project', label:'管理台帳のプロジェクト', options:projects.map(({id, name}) => ({id:projectValue(id), name}))}],
    local:[
      {id:'endpoint', label:'端末名', options:currentEndpoints.map(({name}) => ({id:filterId(name), name}))},
      {id:'registration', label:'端末登録', options:options(registrationLabels)},
      {id:'workState', label:'割当作業の記録区分', options:options(workLabels)},
    ],
    note,
  };
}

const header = mountHubHeader(document, {
  apply(filters) {
    const hash = address(filters);
    if (hash === location.hash && displayed === hash) return;
    history.pushState(null, '', hash);
    lastHash = hash;
    void load();
  },
});
header.setFilters(groups(), readScope());
get('management-filter-limit').textContent = groups().note;
get('settings-overview').hidden = false;
get('settings-management').hidden = false;
get('settings-management').setAttribute('aria-current', 'page');
get('settings-management-unavailable').hidden = true;

async function fetchSnapshot(selection) {
  const filter = selection === '*' ? '' : '?' + new URLSearchParams({project: selection});
  const response = await fetch('/api/local/runner-management' + filter);
  if (!response.ok) throw new Error('Runner snapshot unavailable');
  return response.json();
}

function render(data, filters) {
  const preview = data.status === 'synthetic-preview';
  if (data.status === 'snapshot' || preview) {
    currentEndpoints = data.endpoints;
    const names = new Map(projects.map(({id, name}) => [id, name]));
    const scoped = data.endpoints.filter(endpoint => matches(filters.endpoint, filterId(endpoint.name)) &&
      matches(filters.registration, endpoint.registration));
    const count = '端末 ' + scoped.length + ' 件' + (data.endpointsTruncated ? '（端末名順の先頭 30 台が対象）' : '');
    const summary = filterSummary(groups(), filters);
    const workEmpty = filters.project?.length === 0 || filters.workState?.length === 0;
    const endpointEmpty = filters.endpoint?.length === 0 || filters.registration?.length === 0;
    status.textContent = [preview && '合成データのプレビュー', count, summary,
      endpointEmpty ? '端末条件に選択なし' : !scoped.length && '一致する端末はありません'].filter(Boolean).join(' · ');
    endpoints.replaceChildren(...scoped.map(endpoint => endpointCard({...endpoint,
      work:endpoint.work.filter(work => matches(filters.workState, work.state))}, names, workEmpty, preview)));
    displayed = address(filters);
    displayedSummary = summary;
  } else {
    status.textContent = data.status === 'not-configured' ? '実証台帳は未設定です。'
      : '実証台帳を読み取れません。ローカル Hub の設定と保存形式を確認してください。';
    endpoints.replaceChildren();
    currentEndpoints = [];
    projects = [];
    displayed = undefined;
  }
  header.setFilters(groups(), filters);
}

async function load() {
  const request = ++generation;
  reload.disabled = true;
  endpoints.setAttribute('aria-busy', 'true');
  status.textContent = '実証台帳を読み込んでいます…';
  const filters = readScope();
  const selection = () => filters.project === undefined ? '*' :
    projects.filter(({id}) => filters.project.includes(projectValue(id))).map(({id}) => id).join(',');
  try {
    let data;
    if (filters.project && !projects.length) {
      data = await fetchSnapshot('*');
      if (request !== generation) return;
      projects = data.projects ?? [];
      if (projects.length) data = await fetchSnapshot(selection());
    } else data = await fetchSnapshot(selection());
    if (request !== generation) return;
    projects = data.projects ?? projects;
    render(data, filters);
  } catch {
    if (request === generation) {
      status.textContent = displayed
        ? '再読込に失敗しました。前回の絞り込み結果を表示しています。' + displayedSummary
        : '実証台帳を読み取れません。再読込してください。';
      header.setFilters(groups(), filters);
    }
  } finally {
    if (request === generation) {
      endpoints.removeAttribute('aria-busy');
      reload.disabled = false;
    }
  }
}

reload.addEventListener('click', load);
function restoreScope() {
  if (lastHash === location.hash) return;
  lastHash = location.hash;
  header.dismiss();
  void load();
}
window.addEventListener('popstate', restoreScope);
window.addEventListener('hashchange', restoreScope);
window.addEventListener('pagehide', header.dismiss);
load();
