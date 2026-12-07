import { mountHubHeader } from '/project/ui/project-filter.mjs';
import { projectIds, projectValue } from '/project/application/project-selection.mjs';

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

function endpointCard(endpoint, names, selection, preview) {
  const card = node('article', undefined, 'management-card');
  const heading = node('header', undefined, 'management-card-heading');
  const identity = node('div');
  identity.append(titled('h2', endpoint.name, 'runner'),
    node('p', `Runner · 最終作業記録 ${timestamp(endpoint.lastActivityAt)}`));
  heading.append(identity, node('span', registrationLabels[endpoint.registration], 'management-registration'));
  card.append(heading, resources(preview ? endpoint.resources : undefined));

  const agent = node('section', undefined, 'management-agent');
  const started = endpoint.work.find(work => work.state === 'started');
  const simulated = preview && started && endpoint.simulatedActive === true;
  agent.append(titled('h3', 'エージェント', 'agent'));
  const agentState = simulated ? '模擬稼働中' : '現在の稼働は未確認';
  agent.append(node('p', agentState, simulated ? 'management-running' : undefined));
  if (started) agent.append(node('p', `最終の開始記録 · ${started.id}`));

  const assignments = node('section', undefined, 'management-assignments');
  assignments.append(titled('h3', '担当タスク', 'task'));
  if (endpoint.work.length) {
    const list = node('ul', undefined, 'management-work');
    list.append(...endpoint.work.map(work => workRecord(work, names, simulated && work === started)));
    assignments.append(list);
    if (endpoint.workTruncated) assignments.append(node('small', '未完了を優先して最大6件を表示'));
  } else {
    const empty = selection === '*' ? '担当の記録はありません。'
      : selection === '' ? 'プロジェクトが選択されていません。' : '絞り込みに該当する記録はありません。';
    assignments.append(node('p', empty));
  }
  card.append(agent, assignments);
  return card;
}

const requestedScope = () => new URLSearchParams(location.hash.slice(1)).get('project') ?? '*';
let projects = [];
let generation = 0;
let displayed;
const header = mountHubHeader(document, {
  apply(project) {
    if (project === requestedScope() && project === displayed) return;
    history.pushState(null, '', project === '*' ? location.pathname
      : '#' + new URLSearchParams({project}));
    load();
  },
});
header.setProjects(projects, '*');
get('settings-overview').hidden = false;
get('settings-desk').hidden = false;
get('settings-management').hidden = false;
get('settings-management').setAttribute('aria-current', 'page');
get('settings-management-unavailable').hidden = true;

async function fetchSnapshot(selection) {
  const filter = selection === '*' ? '' : '?' + new URLSearchParams({project: selection});
  const response = await fetch('/api/local/runner-management' + filter);
  if (!response.ok) throw new Error('Runner snapshot unavailable');
  return response.json();
}

function render(data, selection) {
  const preview = data.status === 'synthetic-preview';
  if (data.status === 'snapshot' || preview) {
    const names = new Map(projects.map(({id, name}) => [id, name]));
    const count = data.endpointsTruncated ? '端末名順で先頭30件を表示' : `端末 ${data.endpoints.length}件`;
    const scope = selection === '*' ? 'すべてのプロジェクト'
      : selection === '' ? '選択なし' : projectIds(selection, projects).map(id => names.get(id)).join('・');
    status.textContent = [preview && '合成データのプレビュー', count, scope].filter(Boolean).join(' · ');
    endpoints.replaceChildren(...data.endpoints.map(endpoint => endpointCard(endpoint, names, selection, preview)));
    displayed = selection;
  } else {
    status.textContent = data.status === 'not-configured' ? '実証台帳は未設定です。'
      : '実証台帳を読み取れません。ローカル Hub の設定と保存形式を確認してください。';
    endpoints.replaceChildren();
    displayed = undefined;
  }
}

async function load() {
  const request = ++generation;
  reload.disabled = true;
  endpoints.setAttribute('aria-busy', 'true');
  status.textContent = '実証台帳を読み込んでいます…';
  const requested = requestedScope();
  const normalize = () => requested === '*' ? '*' : projectValue(projectIds(requested, projects), projects);
  try {
    let selection = projects.length ? normalize() : '*';
    let data = await fetchSnapshot(selection);
    if (request !== generation) return;
    if (data.projects && !projects.length) {
      projects = data.projects;
      selection = normalize();
      if (selection !== '*') data = await fetchSnapshot(selection);
      if (request !== generation) return;
    }
    header.setProjects(projects, selection);
    render(data, selection);
  } catch {
    if (request === generation) {
      status.textContent = endpoints.childElementCount
        ? '再読込に失敗しました。前回の絞り込み結果を表示しています。'
        : '実証台帳を読み取れません。再読込してください。';
    }
  } finally {
    if (request === generation) {
      endpoints.removeAttribute('aria-busy');
      reload.disabled = false;
    }
  }
}

reload.addEventListener('click', load);
window.addEventListener('hashchange', () => { header.dismiss(); load(); });
window.addEventListener('pagehide', header.dismiss);
load();
