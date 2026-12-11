import { mountHubHeader } from '/project/ui/project-filter.mjs';
import { filterId, matches, UNKNOWN } from '/project/application/task-scope.mjs';

const get = id => document.getElementById(id);
const status = get('management-status');
const endpoints = get('management-endpoints');
const reload = get('management-reload');
const registrationLabels = {
  pending: '承認待ち', active: '承認済み', 'certificate-expired': '証明書の期限切れ',
  revoked: '失効済み', configured: '表示設定のみ',
};
const certificateExpiryInfo = '保存スナップショットに記録された証明書の期限が切れています。現在のオンライン状態やプロバイダーの認証状態は確認していません。';
const registrationState = endpoint => endpoint.registration === 'active' && endpoint.certificateExpired === true
  ? 'certificate-expired' : endpoint.registration ?? 'configured';
const workLabels = {
  assigned: '開始記録なし', started: '開始記録あり・継続未確認', completed: '完了記録あり',
  reconciled: '運用者が照合済み', expired: '開始期限切れ',
};
const timeFormat = new Intl.DateTimeFormat('ja-JP', {
  dateStyle: 'medium', timeStyle: 'short', timeZone: 'Asia/Tokyo',
});
const paths = {
  unknown: 'M4 4h16v16H4z M9 9a3 3 0 1 1 4 2.8c-.7.4-1 1-1 1.7m0 3h.01',
  cloud: 'M7 18a4 4 0 1 1 .5-8 5 5 0 0 1 9.5 1 3.5 3.5 0 1 1 1 7Z',
  desktop: 'M3 4h18v12H3z M8 20h8m-4-4v4',
  laptop: 'M5 5h14v11H5z m0 11-3 3h20l-3-3',
  server: 'M4 4h16v7H4z m0 9h16v7H4z M7 7.5h.01m0 9h.01m4-9h6m-6 9h6',
  assigned: 'M5 12h14 M12 5a7 7 0 1 0 0 14 7 7 0 0 0 0-14',
  started: 'M12 5a7 7 0 1 0 0 14 7 7 0 0 0 0-14m0 3v4l2 2',
  completed: 'm5 12 5 5 9-10',
  reconciled: 'm3 12 4 4 8-8m-4 8 2 2 8-8',
  expired: 'M12 4 3 20h18z m0 6v4m0 3h.01',
};
const kindLabels = { cloud: 'クラウド', desktop: 'デスクトップ', laptop: 'ノート PC', server: 'ラック・サーバー', unknown: '端末種別不明' };
const shortWorkLabels = { assigned: '開始記録なし', started: '開始記録', completed: '完了記録', reconciled: '照合済み', expired: '期限切れ' };
const staleAfterMs = 24 * 60 * 60 * 1000;
const numbers = new Intl.NumberFormat('ja-JP', { maximumFractionDigits: 1 });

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

const timestamp = value => value == null ? '記録なし' : `${timeFormat.format(value)} JST`;
const unknownGitActivity = '現在の稼働は未確認';
const measured = value => Number.isFinite(value) && value >= 0 && value <= 100;
const percent = value => {
  if (value === 0) return '0%';
  if (value < 0.1) return '0.1% 未満';
  return `${numbers.format(value)}%`;
};
const bytes = value => {
  if (value === undefined) return '不明';
  for (const [power, unit] of [[4, 'TiB'], [3, 'GiB'], [2, 'MiB'], [1, 'KiB']]) {
    if (value >= 1024 ** power) return `${numbers.format(value / 1024 ** power)} ${unit}`;
  }
  return `${value} B`;
};

function resources(profile) {
  const sample = profile?.measurement;
  const quota = profile?.workspaceStorageLimitBytes;
  const storage = quota > 0 && sample?.workspaceUsedBytes !== undefined
    ? sample.workspaceUsedBytes / quota * 100 : undefined;
  const gpuValues = sample?.gpuPercents;
  const gpu = gpuValues?.length && gpuValues.every(measured) ? Math.max(...gpuValues) : undefined;
  const metrics = [
    ['CPU', sample?.cpuPercent],
    ['RAM', sample?.memoryPercent],
    ['ストレージ', storage],
    ['GPU', gpu, profile?.gpus?.length === 0],
  ];
  const list = node('dl', undefined, 'management-resources');
  for (const [label, value, absent] of metrics) {
    const item = node('div', undefined, 'management-metric');
    const known = Number.isFinite(value) && value >= 0;
    const reading = absent ? '搭載なし' : known ? percent(value) : '未計測';
    const bar = node(known && !absent ? 'meter' : 'span', undefined, 'management-meter');
    if (bar.tagName === 'METER') {
      bar.max = 100;
      bar.value = Math.min(100, value);
      bar.optimum = 100;
      bar.setAttribute('aria-label', label);
      bar.setAttribute('aria-valuetext', reading);
    } else {
      bar.dataset.state = absent ? 'absent' : 'unknown';
      bar.setAttribute('aria-hidden', 'true');
    }
    const detail = node('dd');
    detail.append(bar, node('span', reading));
    item.append(node('dt', label), detail);
    list.append(item);
  }
  return list;
}

function hardware(profile) {
  const section = node('section', undefined, 'management-hardware');
  const list = node('dl');
  const property = (label, value) => {
    const row = node('div');
    row.append(node('dt', label), node('dd', value));
    list.append(row);
  };
  property('OS', profile?.os ?? '不明');
  property('CPU モデル', profile?.cpuModel ?? '不明');
  property('利用可能な論理コア', profile?.logicalCores ?? '不明');
  property('割当論理コア', profile?.allocatedLogicalCores ?? '不明');
  property('RAM 容量', bytes(profile?.memoryCapacityBytes));
  property('RAM 割当', bytes(profile?.memoryQuotaBytes));
  property('ワークスペース容量枠', bytes(profile?.workspaceStorageLimitBytes));
  property('ワークスペース使用量', bytes(profile?.measurement?.workspaceUsedBytes));
  section.append(node('h3', '端末仕様'), list, node('h3', 'GPU'));
  if (profile?.gpus?.length) {
    const gpus = node('ul', undefined, 'management-gpus');
    for (const [index, gpu] of profile.gpus.entries()) {
      const usage = profile.measurement?.gpuPercents?.[index];
      const item = node('li');
      item.append(node('strong', gpu.name), node('span', `容量 ${bytes(gpu.capacityBytes)} · 利用率 ${measured(usage) ? percent(usage) : '未計測'}`));
      gpus.append(item);
    }
    section.append(gpus);
  } else section.append(node('p', profile?.gpus ? '搭載なし' : '構成不明'));
  return section;
}

function formatRecordedElapsed(ms) {
  if (ms < 1000) return `${ms} ms`;
  const seconds = Math.floor(ms / 1000);
  if (seconds < 60) return `${seconds}秒`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}分${seconds % 60}秒`;
  return `${Math.floor(minutes / 60)}時間${minutes % 60}分`;
}

function workRecord(work, names) {
  const item = node('li');
  item.append(node('strong', work.id), node('span', names.get(work.projectId) ?? 'プロジェクト不明'),
    node('span', workLabels[work.state], 'management-work-state'));
  const details = [];
  if (work.startedAt !== null) details.push('開始 ' + timestamp(work.startedAt));
  if (work.completedAt !== null) details.push('完了 ' + timestamp(work.completedAt));
  if (work.recordedElapsedMs != null) {
    details.push(`開始許可→結果 ${formatRecordedElapsed(work.recordedElapsedMs)}`);
  }
  if (Number.isSafeInteger(work.recordedAnswer)) details.push(`結果 ${work.recordedAnswer}`);
  if (details.length) item.append(node('small', details.join(' · ')));
  return item;
}

function taskState(work, hasLedger, truncated) {
  const list = node('ul', undefined, 'management-task-state');
  list.setAttribute('aria-label', '割当作業の記録');
  for (const [state, label] of Object.entries(shortWorkLabels)) {
    const count = work.filter(row => row.state === state).length;
    if (count) {
      const item = titled('li', `${label} ${count}`, state);
      item.dataset.state = state;
      list.append(item);
    }
  }
  if (!list.children.length) list.append(titled('li', !hasLedger ? '作業記録未確認' :
    truncated ? '取得範囲に該当なし' : '該当作業 0 件', 'unknown'));
  return list;
}

function updateCard(card, endpoint, names) {
  const { profile, registration, work } = endpoint;
  const kind = profile?.kind ?? 'unknown';
  const heading = card.querySelector('header');
  const identity = node('div');
  const title = titled('h2', profile?.label ?? endpoint.name, kind);
  title.firstElementChild.title = kindLabels[kind];
  identity.append(title, node('p', `${kindLabels[kind]} · ${profile?.os ?? 'OS 不明'}`));
  const state = registrationState(endpoint);
  const expiredCertificate = state === 'certificate-expired';
  const badge = node('span', registrationLabels[state], 'management-registration');
  badge.dataset.state = state;
  if (expiredCertificate) {
    badge.title = certificateExpiryInfo;
    badge.prepend(icon('expired'));
  }
  heading.replaceChildren(identity, badge);
  const sample = profile?.measurement;
  const stale = sample && Date.now() - sample.measuredAt >= staleAfterMs;
  const source = node('p', sample ? `保存計測 · ${timestamp(sample.measuredAt)}${stale ? ' · 24 時間以上前' : ''}`
    : '保存計測なし', 'management-sample');
  const hasLedger = registration !== null;
  const summary = card.querySelector('summary');
  const summaryLabel = expiredCertificate ? '端末仕様と作業記録・証明書の説明' : '端末仕様と作業記録';
  if (summary.textContent !== summaryLabel) summary.textContent = summaryLabel;
  summary.setAttribute('aria-label', `${profile?.label ?? endpoint.name}の${summaryLabel}`);
  for (const child of [...card.children].slice(1, -1)) child.remove();
  heading.after(resources(profile), source, taskState(work, hasLedger, endpoint.workTruncated));

  const agent = node('section', undefined, 'management-agent');
  const observed = endpoint.activeObservedGitJobs;
  const observation = node('div', undefined, 'management-observation-summary');
  observation.append(node('p', Number.isSafeInteger(observed) && observed >= 0
    ? `稼働を観測した Git 事前確認: ${observed} 件` : unknownGitActivity, 'management-observation-count'));
  if (endpoint.lastGitObservationAtMs != null) {
    observation.append(node('p', `Git 事前確認の最終観測 · ${timestamp(endpoint.lastGitObservationAtMs)}`));
  }
  if (endpoint.aiWorkerObservation === 'unconnected' && state === 'active') {
    observation.append(node('p', 'AIワーカー: 観測未接続'));
  }
  agent.append(node('h3', '割当作業'), observation);
  if (hasLedger) agent.append(node('p', `最終作業記録 · ${timestamp(endpoint.lastActivityAt)}`));
  if (work.length) {
    const list = node('ul', undefined, 'management-work');
    list.append(...work.map(row => workRecord(row, names)));
    agent.append(list);
  } else {
    agent.append(node('p', !hasLedger ? 'この端末の台帳記録は未確認です。' :
      endpoint.workTruncated ? '取得範囲に該当する作業はありません。' : '該当する割当作業 0 件'));
  }
  const content = card.querySelector('.management-details-body');
  const specs = hardware(profile);
  if (expiredCertificate) specs.prepend(node('p', certificateExpiryInfo));
  content.replaceChildren(specs, agent);
}

function endpointCards(devices, names) {
  const cards = new Map([...endpoints.children].map(card => [card.dataset.device, card]));
  let next = endpoints.firstElementChild;
  for (const endpoint of devices) {
    let card = cards.get(endpoint.name);
    if (!card) {
      card = node('article', undefined, 'management-card');
      card.dataset.device = endpoint.name;
      const details = node('details', undefined, 'management-details');
      details.append(node('summary', '端末仕様と作業記録'), node('div', undefined, 'management-details-body'));
      card.append(node('header', undefined, 'management-card-heading'), details);
    }
    updateCard(card, endpoint, names);
    if (card !== next) endpoints.insertBefore(card, next);
    next = card.nextElementSibling;
    cards.delete(endpoint.name);
  }
  for (const card of cards.values()) card.remove();
}

const fields = ['project', 'endpoint', 'registration', 'workState'];
const projectValue = id => id === 'unclassified' ? UNKNOWN : filterId(id);
let projects = [];
let currentEndpoints = [];
let generation = 0;
let displayed;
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
  const note = '端末は ID 順の先頭 30 台が対象です。台帳プロジェクトで絞った後、端末ごとに未完了優先の先頭 6 件を取得し、記録区分で絞ります。';
  if (!projects.length) return {scope:[], local:[], note};
  return {
    scope:[{id:'project', label:'管理台帳のプロジェクト', options:projects.map(({id, name}) => ({id:projectValue(id), name}))}],
    local:[
      {id:'endpoint', label:'端末名', options:currentEndpoints.map(({name, profile}) => ({
        id:filterId(name), name:profile?.label && profile.label !== name ? `${profile.label}（${name}）` : name,
      }))},
      {id:'registration', label:'端末登録（保存記録）', options:options(registrationLabels)},
      {id:'workState', label:'割当作業の記録区分', options:options(workLabels)},
    ],
    note,
  };
}

const header = mountHubHeader(document, {
  managementPage: true,
  apply(filters) {
    const hash = address(filters);
    if (hash === location.hash && displayed === hash) return;
    history.pushState(null, '', hash);
    lastHash = hash;
    void load();
  },
});
header.setFilters(groups(), readScope());

async function fetchSnapshot(selection) {
  const filter = selection === '*' ? '' : '?' + new URLSearchParams({project: selection});
  const response = await fetch('/api/local/runner-management' + filter);
  if (!response.ok) throw new Error('Runner snapshot unavailable');
  return response.json();
}

function render(data, filters) {
  const refresh = displayed === address(filters);
  const focused = document.activeElement;
  const focusedCard = endpoints.contains(focused);
  const scroll = window.scrollY;
  currentEndpoints = data.endpoints ?? [];
  const names = new Map(projects.map(({id, name}) => [id, name]));
  const scoped = currentEndpoints.filter(endpoint => matches(filters.endpoint, filterId(endpoint.name)) &&
    matches(filters.registration, registrationState(endpoint)));
  const ledgerNotice = data.status === 'not-configured' ? '台帳未設定' :
    data.status === 'unavailable' ? '台帳を読み取れません' : '';
  status.textContent = [
    `端末 ${scoped.length} 台${data.endpointsTruncated ? '（表示上限あり）' : ''}`,
    ledgerNotice,
    data.profileStatus === 'unavailable' && '端末設定を読み取れません',
  ].filter(Boolean).join(' · ');
  endpointCards(scoped.map(endpoint => ({
    ...endpoint, work:endpoint.work.filter(work => matches(filters.workState, work.state)),
  })), names);
  displayed = address(filters);
  header.setFilters(groups(), filters);
  if (refresh) {
    if (focusedCard && document.activeElement !== focused) {
      (focused.isConnected ? focused : reload).focus({preventScroll: true});
    }
    window.scrollTo({top: scroll, behavior: 'instant'});
  }
}

async function load() {
  const request = ++generation;
  reload.setAttribute('aria-disabled', 'true');
  endpoints.setAttribute('aria-busy', 'true');
  if (!displayed) status.textContent = '端末情報を読み込んでいます…';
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
    projects = data.projects ?? [];
    render(data, filters);
  } catch {
    if (request === generation) {
      status.textContent = displayed
        ? '再読込に失敗しました。前回の表示を保持しています。'
        : '端末情報を読み取れません。再読込してください。';
      for (const count of endpoints.querySelectorAll('.management-observation-count')) {
        count.textContent = unknownGitActivity;
      }
      header.setFilters(groups(), filters);
    }
  } finally {
    if (request === generation) {
      endpoints.removeAttribute('aria-busy');
      reload.removeAttribute('aria-disabled');
    }
  }
}

reload.addEventListener('click', () => {
  if (reload.getAttribute('aria-disabled') !== 'true') void load();
});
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
