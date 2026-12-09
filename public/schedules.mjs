const endpoint = '/api/local/schedules';
const status = document.querySelector('#schedule-status');
const controls = document.querySelector('#schedule-controls');
const list = document.querySelector('#schedule-list');
const reload = document.querySelector('#schedule-reload');
const form = document.querySelector('#schedule-create');
const fields = form.querySelector('fieldset');
const runner = form.elements.namedItem('runner');
const targetNote = document.querySelector('#schedule-target-note');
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

function scheduleCard(schedule) {
  const { scheduleId, runner, intervalMs, enabled, nextDueMs, latestOccurrence, lastResult } = schedule;
  const item = document.createElement('li');
  item.append(element('h3', scheduleId), element('p', `${runner} · ${intervalMs / 1000} 秒間隔 · ${enabled ? '有効' : '停止済み'}`),
    element('p', `次回予定　${nextDueMs === null ? 'なし' : utc(nextDueMs)}`),
    element('p', `直近の予定回　${latestOccurrence ? `${utc(latestOccurrence.dueMs)} · ${labels[latestOccurrence.status]}` : '記録なし'}`));
  const result = lastResult
    ? `${utc(lastResult.completedAt)} · ${labels[lastResult.result.status]}${lastResult.result.status === 'completed' ? `（合計 ${lastResult.result.answer}）` : ''}`
    : '記録なし';
  item.append(element('p', `最後に受領した結果　${result}`));
  if (enabled) {
    const pause = element('button', '停止する');
    pause.type = 'button';
    pause.className = 'hub-control schedule-pause';
    pause.setAttribute('aria-label', `${scheduleId} を停止する`);
    pause.addEventListener('click', () => {
      if (window.confirm(`${scheduleId} の今後の割り当てを停止しますか？ 既存の割り当ては継続します。再開には別の予定 ID で登録してください。`)) {
        void update('PATCH', { scheduleId });
      }
    });
    item.append(pause);
  }
  item.append(scheduleHistory(scheduleId));
  return item;
}

async function refresh() {
  const data = await request('GET');
  if (data.status === 'not-configured') {
    controls.hidden = true;
    return '定期実行の保存先が未設定です。運用手順に従って Runner データベースを指定してください。';
  }
  const previous = runner.value;
  runner.replaceChildren(...data.runners.map(id => new Option(id, id)));
  if (data.runners.includes(previous)) runner.value = previous;
  targetNote.hidden = data.runners.length !== 0;
  const entries = document.createElement('ul');
  entries.className = 'schedule-list';
  for (const schedule of data.schedules) entries.append(scheduleCard(schedule));
  list.replaceChildren(data.schedules.length ? entries : element('p', '登録済みの予定はありません。'));
  controls.hidden = false;
  return '';
}

function busy(value) {
  reload.disabled = value;
  fields.disabled = value || !runner.value;
  for (const button of list.querySelectorAll('.schedule-pause')) button.disabled = value;
}

async function update(method = 'GET', body) {
  if (reload.disabled) return;
  busy(true);
  status.textContent = method === 'GET' ? '定期実行を読み込んでいます…' : '保存しています…';
  let saved = '';
  try {
    if (method !== 'GET') {
      const schedule = await request(method, body);
      saved = schedule.enabled ? '予定を登録しました。' : '予定は停止済みです。';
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
form.addEventListener('submit', event => {
  event.preventDefault();
  void update('POST', Object.fromEntries(new FormData(form)));
});
void update();
