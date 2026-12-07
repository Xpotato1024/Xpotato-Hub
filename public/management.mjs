const status = document.querySelector('#management-status');
const endpoints = document.querySelector('#management-endpoints');
const reload = document.querySelector('#management-reload');
const registrationLabels = { pending: '承認待ち', active: '承認済み', revoked: '失効済み' };
const timeFormat = new Intl.DateTimeFormat('ja-JP', {
  dateStyle: 'medium', timeStyle: 'short', timeZone: 'Asia/Tokyo',
});

function node(tag, value) {
  const element = document.createElement(tag);
  element.textContent = value;
  return element;
}

const timestamp = value => value === null ? '記録なし' : `${timeFormat.format(value)} JST`;

function elapsed({ startedAt, completedAt }, now) {
  const end = completedAt ?? now;
  if (startedAt === null || end < startedAt) return '不明';
  const minutes = Math.floor((end - startedAt) / 60000);
  if (minutes === 0) return '1分未満';
  const days = Math.floor(minutes / 1440);
  const hours = Math.floor(minutes / 60) % 24;
  return `${days ? `${days}日 ` : ''}${hours ? `${hours}時間 ` : ''}${minutes % 60}分`;
}

function detail(list, label, value) {
  list.append(node('dt', label), node('dd', value));
}

function workRecord(work, now) {
  const item = document.createElement('li');
  const heading = node('strong', work.id);
  const details = document.createElement('dl');
  const workState = work.completedAt !== null ? '完了記録あり'
    : work.startedAt !== null ? '開始記録あり・継続未確認' : '割当済み・開始記録なし';
  detail(details, '作業記録', workState);
  detail(details, '開始', timestamp(work.startedAt));
  detail(details, '完了', timestamp(work.completedAt));
  detail(details, work.completedAt === null ? '記録上の開始からの経過（再読込時点）' : '記録上の開始から完了まで', elapsed(work, now));
  item.append(heading, details);
  return item;
}

function endpointCard(endpoint, now) {
  const card = document.createElement('section');
  card.className = 'management-card';
  const details = document.createElement('dl');
  detail(details, '登録状態', registrationLabels[endpoint.registration]);
  detail(details, '最後に記録された作業活動', timestamp(endpoint.lastActivityAt));
  card.append(node('h2', endpoint.name), details, node('h3', '割当・作業履歴'));
  if (!endpoint.work.length) {
    card.append(node('p', '割当の記録はありません。'));
  } else {
    const list = document.createElement('ul');
    list.className = 'management-work';
    list.append(...endpoint.work.map(work => workRecord(work, now)));
    card.append(list);
    if (endpoint.workTruncated) card.append(node('p', '未完了の割当を優先し、直近の作業記録を最大6件表示しています。'));
  }
  return card;
}

async function load() {
  reload.disabled = true;
  endpoints.replaceChildren();
  status.textContent = '実証台帳を読み込んでいます…';
  try {
    const response = await fetch('/api/local/runner-management');
    if (!response.ok) throw new Error();
    const data = await response.json();
    if (data.status === 'not-configured') {
      status.textContent = '実証台帳は未設定です。';
    } else if (data.status === 'snapshot') {
      const now = Date.now();
      status.textContent = data.endpointsTruncated ? '端末名順で先頭30件を表示しています。'
        : data.endpoints.length ? `登録記録 ${data.endpoints.length}件` : '端末の登録記録はありません。';
      endpoints.replaceChildren(...data.endpoints.map(endpoint => endpointCard(endpoint, now)));
    } else {
      status.textContent = '実証台帳を読み取れません。ローカル Hub の設定と保存形式を確認してください。';
    }
  } catch {
    status.textContent = '実証台帳を読み取れません。再読込してください。';
  } finally {
    reload.disabled = false;
  }
}

reload.addEventListener('click', load);
load();
