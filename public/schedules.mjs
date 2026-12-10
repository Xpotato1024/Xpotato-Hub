const endpoint = '/api/local/schedules';
const status = document.querySelector('#schedule-status');
const controls = document.querySelector('#schedule-controls');
const list = document.querySelector('#schedule-list');
const reload = document.querySelector('#schedule-reload');
const form = document.querySelector('#schedule-create');
const fields = form.querySelector('fieldset');
const planSelect = form.elements.namedItem('plan');
const runner = form.elements.namedItem('runner');
const submit = form.querySelector('button[type="submit"]');
const targetNote = document.querySelector('#schedule-target-note');
let runners = [];
let hostMemoryRunners = [];
let hostMemoryPlan;
const labels = {
  assigned: '割り当て済み',
  'start-authorized': '開始許可済み',
  'result-recorded': '結果受領済み',
  reconciled: '照合済み',
  'expired-unstarted': '開始期限切れ',
  'skipped-busy': '未完了の作業があるため見送り',
  'skipped-late': '開始期限を過ぎたため見送り',
  'skipped-runner-unavailable': 'Runner が利用できないため見送り',
  completed: '成功',
  'launch-failed': '起動失敗',
  'worker-failed': '実行失敗',
  'timed-out': '時間切れ',
  'invalid-output': '不正な出力',
};

function element(name, text) {
  const node = document.createElement(name);
  node.textContent = text;
  return node;
}

function utc(ms) {
  return new Date(ms).toISOString().replace('T', ' ').replace(/(?:\.000)?Z$/, ' UTC');
}

async function request(method, body, scheduleId) {
  const url = scheduleId === undefined ? endpoint : `${endpoint}?${new URLSearchParams({ scheduleId })}`;
  const response = await fetch(url, {
    method,
    ...(body && { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }),
  });
  const data = await response.json();
  if (!response.ok) throw new Error(data.error);
  return data;
}

function scheduleHistory(scheduleId) {
  const details = document.createElement('details');
  details.setAttribute('name', 'schedule-history');
  const message = element('p', '');
  message.setAttribute('role', 'status');
  const entries = document.createElement('ol');
  entries.hidden = true;
  details.append(element('summary', '最近の実行・見送り履歴'), message, entries);
  let loading = false;
  details.addEventListener('toggle', async () => {
    if (!details.open || loading) return;
    loading = true;
    entries.hidden = true;
    message.textContent = '履歴を読み込んでいます…';
    try {
      const { occurrences } = await request('GET', undefined, scheduleId);
      if (!occurrences) throw new Error();
      entries.replaceChildren(...occurrences.map(({ dueMs, status }) =>
        element('li', `${utc(dueMs)} · ${labels[status]}`)));
      entries.hidden = occurrences.length === 0;
      message.textContent = occurrences.length ? '' : '履歴はありません。';
    } catch {
      message.textContent = '履歴を読み込めませんでした。';
    } finally {
      loading = false;
    }
  });
  return details;
}

const gibFormat = new Intl.NumberFormat('ja-JP', { maximumFractionDigits: 2 });

function resultCaption(plan, lastResult) {
  if (!lastResult?.result) return '記録なし';
  const { completedAt, result } = lastResult;
  const label = labels[result.status] ?? '不明';
  const received = `${utc(completedAt)} · ${label}`;
  if (result.status !== 'completed') return received;
  if (!plan) return `${received}（合計 ${result.answer}）`;

  const { collectedAtMs, totalBytes, freeBytes } = result;
  if (!Number.isSafeInteger(collectedAtMs) || collectedAtMs <= 0 || collectedAtMs > 8.64e15 ||
      !Number.isSafeInteger(totalBytes) || totalBytes <= 0 ||
      !Number.isSafeInteger(freeBytes) || freeBytes < 0 || freeBytes > totalBytes) {
    return received;
  }
  const free = gibFormat.format(freeBytes / 2 ** 30);
  const total = gibFormat.format(totalBytes / 2 ** 30);
  return `${utc(collectedAtMs)} · ${label}（空き ${free} / 合計 ${total} GiB）`;
}

function scheduleCard(schedule) {
  const { scheduleId, runner, intervalMs, enabled, nextDueMs, latestOccurrence, lastResult, plan } = schedule;
  const overdue = schedule.nextOccurrenceOverdue === true ? ' · 予定時刻を過ぎても判定記録なし' : '';
  const item = document.createElement('li');
  item.append(element('h3', scheduleId), element('p', `${runner} · ${intervalMs / 1000} 秒間隔 · ${enabled ? '有効' : '停止済み'}`),
    element('p', `次回予定　${nextDueMs === null ? 'なし' : utc(nextDueMs)}${overdue}`),
    element('p', `直近の予定回　${latestOccurrence ? `${utc(latestOccurrence.dueMs)} · ${labels[latestOccurrence.status]}` : '記録なし'}`));
  item.append(element('p', `最後に受領した結果　${resultCaption(plan, lastResult)}`));
  if (enabled) {
    const pause = element('button', '停止する');
    pause.type = 'button';
    pause.className = 'hub-control schedule-pause';
    pause.setAttribute('aria-label', `${scheduleId} を停止する`);
    pause.addEventListener('click', () => {
      if (window.confirm(`${scheduleId} の今後の割り当てを停止しますか？ 既存の割り当ては継続します。`)) {
        void update('PATCH', { scheduleId });
      }
    });
    item.append(pause);
  } else {
    const resume = element('button', '再開する');
    resume.type = 'button';
    resume.className = 'hub-control';
    resume.setAttribute('aria-label', `${scheduleId} を再開する`);
    resume.addEventListener('click', () => {
      if (window.confirm(`${scheduleId} を同じ Runner と実行間隔で再開しますか？ 停止中に過ぎた予定回は実行されません。`)) {
        void update('PATCH', { scheduleId, action: 'resume' });
      }
    });
    item.append(resume);
  }
  item.append(scheduleHistory(scheduleId));
  return item;
}

function renderRunners() {
  const memory = planSelect.value === 'memory';
  const eligible = memory ? hostMemoryRunners : runners;
  const previous = runner.value;
  runner.replaceChildren(...eligible.map(id => new Option(id, id)));
  if (eligible.includes(previous)) runner.value = previous;
  submit.disabled = eligible.length === 0;
  targetNote.textContent = memory
    ? 'メモリ採取を有効にした承認済み Runner がありません。'
    : '登録先にできる承認済み Runner がありません。';
  targetNote.hidden = eligible.length !== 0;
}

async function refresh() {
  const data = await request('GET');
  if (data.status === 'not-configured') {
    controls.hidden = true;
    return '定期実行の保存先が未設定です。運用手順に従って Runner データベースを指定してください。';
  }
  runners = data.runners;
  hostMemoryPlan = data.hostMemoryPlan;
  hostMemoryRunners = hostMemoryPlan ? (data.hostMemoryRunners ?? []) : [];
  renderRunners();
  const entries = document.createElement('ul');
  entries.className = 'schedule-list';
  for (const schedule of data.schedules) entries.append(scheduleCard(schedule));
  list.replaceChildren(data.schedules.length ? entries : element('p', '登録済みの予定はありません。'));
  controls.hidden = false;
  return '';
}

function busy(value) {
  reload.disabled = value;
  fields.disabled = value;
  for (const button of list.querySelectorAll('button')) button.disabled = value;
}

async function update(method = 'GET', body) {
  if (reload.disabled) return;
  busy(true);
  status.textContent = method === 'GET' ? '定期実行を読み込んでいます…' : '保存しています…';
  let saved = '';
  try {
    if (method !== 'GET') {
      const schedule = await request(method, body);
      const enabledMessage = body.action === 'resume' ? '予定を再開しました。' : '予定を登録しました。';
      saved = schedule.enabled ? enabledMessage : '予定は停止済みです。';
      if (method === 'POST') form.elements.namedItem('scheduleId').value = '';
    }
    const notice = await refresh();
    status.textContent = [saved, notice].filter(Boolean).join(' ') || '予定を読み込みました。';
  } catch (error) {
    if (method === 'GET' || saved) controls.hidden = true;
    status.textContent = `${saved}${error.message || '定期実行の操作に失敗しました。'}`;
  } finally {
    busy(false);
    if (method === 'PATCH' && saved) reload.focus();
  }
}

reload.addEventListener('click', () => void update());
planSelect.addEventListener('change', renderRunners);
form.addEventListener('submit', event => {
  event.preventDefault();
  if (fields.disabled || submit.disabled || !runner.value) return;
  const { scheduleId, runner: runnerId, firstUtc, intervalSeconds } = Object.fromEntries(new FormData(form));
  const body = { scheduleId, runner: runnerId, firstUtc, intervalSeconds };
  void update('POST', planSelect.value === 'memory' ? { ...body, ...hostMemoryPlan } : body);
});
void update();
