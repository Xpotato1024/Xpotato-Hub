import { statuses, stale, overdue, filterTasks, sortTasks } from './model.mjs';
const $ = s => document.querySelector(s);
function decorateButton(e) { e.classList.add('dads-button'); e.dataset.type = e.classList.contains('primary') ? 'solid-fill' : e.classList.contains('text-button') ? 'text' : 'outline'; e.dataset.size = e.classList.contains('open-details') ? 'sm' : 'md'; return e; }
const el = (tag, attrs = {}, text = '') => { const e = document.createElement(tag); for (const [k, v] of Object.entries(attrs)) { if (k === 'class') e.className = v; else e.setAttribute(k, v); } if (text) e.textContent = text; if (tag === 'button') decorateButton(e); return e; };
document.querySelectorAll('button').forEach(decorateButton);
document.querySelectorAll('input:not([type=checkbox])').forEach(e => { e.classList.add('dads-input-text__input'); e.dataset.size = 'md'; });
document.querySelectorAll('#edit-form [required]').forEach(e => { const label = e.closest('label'); if (label) label.insertBefore(el('small', {class:'required-note'}, '※必須'), e); });
const format = (value, full = false) => value ? new Intl.DateTimeFormat('ja-JP', { timeZone: 'Asia/Tokyo', month: '2-digit', day: '2-digit', ...(full ? { year: 'numeric', hour: '2-digit', minute: '2-digit' } : {}) }).format(new Date(value)) : '未確認';
const state = { data: null, project: '', expanded: new Set(), editing: null, revision: null, loadedAt: null, readOnly: false };
const statusClass = { '作業中': 'working', '本人待ち': 'owner', '判断待ち': 'decision', '準備済': 'ready', '完了': 'done', '稼働中': 'working' };
for (const label of statuses) { $('#status').append(el('option', { value: label }, label)); $('[name=status]').append(el('option', { value: label }, label)); }
$('#today').textContent = new Intl.DateTimeFormat('ja-JP', { timeZone: 'Asia/Tokyo', year: 'numeric', month: 'long', day: 'numeric', weekday: 'short' }).format(new Date());
function filters() { return { project: state.project, q: $('#search').value, status: $('#status').value, completed: $('#completed').checked, stale: $('#stale').checked, overdue: $('#overdue').checked }; }
function updateNav() {
  const tasks = state.data.tasks;
  const projects = [...new Set(tasks.map(t => t.project))];
  $('#projects').replaceChildren();
  for (const p of ['', ...projects]) {
    const count = tasks.filter(t => (p === '完了参考' || t.status !== '完了') && (!p || t.project === p)).length;
    const btn = el('button', { class: `project-btn ${state.project === p ? 'selected' : ''}`, 'aria-pressed': String(state.project === p) });
    btn.append(el('span', {}, p || 'すべてのプロジェクト'), el('span', { class: 'number' }, String(count)));
    btn.onclick = () => { state.project = p; if (p === '完了参考') $('#completed').checked = true; updateNav(); renderList(); };
    $('#projects').append(btn);
  }
  $('#project-options').replaceChildren(...projects.map(p => el('option', { value: p })));
}
function badge(t) { return el('span', { class: `status status-${statusClass[t.status] || 'unknown'}` }, t.status); }
function deadlineNodes(t) {
  if (!t.deadline) return [el('span', { class: 'muted' }, '未設定')];
  const d = t.deadline;
  const date = el('div', {}, d.date ? `${d.date.slice(5).replace('-', '/')} (${d.date.slice(0, 4)})` : '日付未確定');
  const kind = el('span', { class: `deadline-kind ${d.kind === '正式' ? 'formal' : ''}` }, d.kind);
  kind.title = d.label;
  const parts = [date, kind];
  if (overdue(t)) parts.push(el('span', { class: 'overdue-badge' }, '期限超過'));
  return parts;
}
function link(label, url) { return el('a', { href: url, target: '_blank', rel: 'noopener noreferrer' }, `${label} ↗`); }
function taskRow(t) {
  const row = el('article', { class: 'task', role: 'listitem' });
  const top = el('div', { class: 'task-top' });
  const identity = el('div', { class: 'task-identity' }); identity.append(el('div', { class: 'project-label' }, t.project), el('div', { class: 'task-title' }, t.title));
  const status = el('div', { class: 'task-status' }); status.append(badge(t));
  const action = el('div', { class: 'task-action' }); action.append(el('div', { class: 'next-action' }, t.nextAction), el('div', { class: 'owner' }, `担当：${t.owner}`));
  const deadline = el('div', { class: 'task-deadline deadline' }); deadline.append(...deadlineNodes(t));
  const dates = el('div', { class: 'task-dates dates' }); dates.append(el('div', {}, `確認 ${format(t.verifiedAt)}`), el('div', {}, `更新 ${format(t.updatedAt)}`));
  if (stale(t)) dates.append(el('span', { class: 'stale-badge' }, t.verifiedAt ? '古い情報' : '確認日時なし'));
  const open = state.expanded.has(t.id);
  const details = el('div', { class: 'task-details', id: `detail-${t.id}` }); details.hidden = !open;
  const button = el('button', { class: 'open-details', 'aria-expanded': String(open), 'aria-controls': details.id, 'aria-label': `${t.title}の詳細` }, open ? '閉' : '詳細');
  button.onclick = () => { if (state.expanded.has(t.id)) state.expanded.delete(t.id); else state.expanded.add(t.id); details.hidden = !state.expanded.has(t.id); button.setAttribute('aria-expanded', String(!details.hidden)); button.textContent = details.hidden ? '詳細' : '閉'; };
  action.prepend(el('span', {class:'mobile-label'}, '次のaction')); deadline.prepend(el('span', {class:'mobile-label'}, '期限'));
  top.append(identity, status, action, deadline, dates, button);
  const grid = el('div', { class: 'detail-grid' });
  const info = el('div'); info.append(el('div', { class: 'detail-label' }, '補足 / 完了根拠'), el('p', {}, t.notes || '補足なし'));
  if (t.completionNote) info.append(el('p', {}, `完了根拠：${t.completionNote}`));
  const provenance = el('div'); provenance.append(el('div', { class: 'detail-label' }, '確認・更新 / 期限の説明'), el('p', {}, `最終確認：${format(t.verifiedAt, true)}\n更新：${format(t.updatedAt, true)}\n期限：${t.deadline?.label || '未設定'}\nID：${t.id}`));
  if (t.progressRef) { const p = t.progressRef; provenance.append(el('div', { class: 'detail-label' }, '進捗参照ID（permalink未取得）'), el('p', { class: 'ref-id' }, `Codex ${p.taskLabel}：${p.taskId}\nSlack：${p.slackWorkspace} / ${p.slackChannel}\nroot：${p.slackRoot}`)); }
  grid.append(info, provenance); details.append(grid);
  const actions = el('div', { class: 'detail-actions' });
  const edit = el('button', { class: 'quiet' }, state.readOnly ? '閲覧専用' : '明示更新'); edit.disabled = state.readOnly; edit.onclick = () => editTask(t); actions.append(edit);
  actions.append(t.sourceUrl ? link('根拠を開く', t.sourceUrl) : el('span', { class: 'muted' }, '根拠URL 未登録'));
  actions.append(t.progressThread ? link('進捗thread', t.progressThread) : el('span', { class: 'muted' }, '進捗thread URL 未取得'));
  details.append(actions); row.append(top, details); return row;
}
function renderList() {
  const tasks = sortTasks(filterTasks(state.data.tasks, filters()), $('#sort').value);
  $('#list-title').textContent = state.project || 'すべての残件';
  $('#result-count').textContent = `${tasks.length}件 / 全${state.data.tasks.length}件`;
  $('#tasks').replaceChildren(...tasks.map(taskRow)); $('#empty').hidden = !!tasks.length;
}
function render() {
  const data = state.data, open = data.tasks.filter(t => t.status !== '完了');
  const readNote = el('span', { class: 'notice-read' }, `原本を読み込んだ時刻 ${format(state.loadedAt, true)} JST は、各タスクの確認日時とは別です。根拠の確認は詳細から明示更新してください。`);
  $('#notice').replaceChildren(el('strong', {}, '手入力の棚卸し'), document.createTextNode(` · 原本棚卸し ${format(data.seededAt, true)} JST。自動同期はしていません。`), el('br'), readNote, el('span', { class: 'notice-mobile' }, '根拠の確認は、項目ごとに明示更新。'));
  $('#notice').title = data.sourceNote;
  if (state.readOnly) $('#notice').append(el('br'), el('strong', {}, 'この入口は閲覧専用です。更新はlocalhostで行ってください。'));
  $('#count-open').textContent = open.length;
  $('#count-owner').textContent = open.filter(t => t.status === '本人待ち').length;
  $('#count-decision').textContent = open.filter(t => t.status === '判断待ち').length;
  $('#count-unknown').textContent = open.filter(t => t.status === '未確認').length;
  $('#count-stale').textContent = open.filter(t => stale(t)).length;
  const dated = sortTasks(open.filter(t => t.deadline?.date), 'deadline').slice(0, 3);
  $('#milestones').replaceChildren(...dated.map(t => { const node = el('div', { class: 'milestone' }); const date = el('div', { class: 'milestone-date' }); date.append(...deadlineNodes(t).slice(0,2)); node.append(date, el('div', { class: 'milestone-name' }, `${t.project} · ${t.title}${overdue(t) ? ' · 期限超過' : ''}`)); return node; }));
  if (!dated.length) $('#milestones').append(el('div', { class: 'milestone' }, '日付の確定した残件はありません'));
  updateNav(); renderList();
  $('#history-count').textContent = `${data.history.length}件`;
  const history = [...data.history].reverse().slice(0, 50).map(h => { const e = el('div', { class: 'history-entry' }); e.append(el('small', {}, `r${h.revision} · ${format(h.at, true)} JST · ${h.after?.id || h.before?.id || '原本'}`), el('div', {}, `${h.after?.title || ''}：${h.before?.status || '新規'} → ${h.after?.status || 'なし'}`), el('div', {}, h.reason)); return e; });
  $('#history').replaceChildren(...(history.length ? history : [el('p', {}, '初期seed以降の更新はありません。変更前後の全文は原本JSONのhistoryに記録されます。')]));
  $('#revision').textContent = `原本 r${data.revision} · 最終更新 ${format(data.updatedAt, true)} JST`;
}
async function load() {
  $('#reload').disabled = true;
  try { const r = await fetch('/api/tasks'); if (!r.ok) throw new Error((await r.json()).error); state.readOnly = r.headers.get('x-task-desk-access') === 'read-only'; state.data = await r.json(); state.loadedAt = new Date().toISOString(); render(); $('#add').disabled = state.readOnly; $('#export').disabled = false; }
  catch (e) { $('#notice').textContent = `読み込み失敗：${e.message}。前回表示があれば古い表示です。再読込してください。`; if (!state.data) { $('#add').disabled = true; $('#export').disabled = true; } }
  finally { $('#reload').disabled = false; }
}
function editTask(t = null) {
  if (state.readOnly) return;
  state.editing = t ? structuredClone(t) : null; state.revision = state.data.revision;
  const f = $('#edit-form'); f.reset(); $('#form-error').textContent = '';
  const blank = { id: `task-${Date.now().toString(36)}`, project: state.project || '', title: '', status: '未確認', nextAction: '', owner: '未確認', notes: '', completionNote: '', sourceUrl: '', progressThread: '' };
  for (const key of Object.keys(blank)) f.elements.namedItem(key).value = t?.[key] || blank[key];
  f.elements.id.readOnly = !!t;
  f.elements.deadlineKind.value = t?.deadline?.kind || ''; f.elements.deadlineDate.value = t?.deadline?.date || ''; f.elements.deadlineLabel.value = t?.deadline?.label || '';
  $('#editor-title').textContent = t ? 'タスクを明示更新' : '新しいタスク';
  $('#previous-check').textContent = t ? `前回確認：${format(t.verifiedAt, true)} JST。チェックしない場合は確認日時を維持します。` : '根拠を確認していない新規項目は、確認日時を未確認のまま保存します。';
  $('#editor').showModal(); f.elements.namedItem(t ? 'title' : 'project').focus();
}
$('#edit-form').addEventListener('submit', async event => {
  event.preventDefault(); const f = event.currentTarget;
  if (state.readOnly) { $('#form-error').textContent = 'この入口は閲覧専用です'; return; }
  const value = name => f.elements.namedItem(name).value.trim();
  if (!value('deadlineKind') && (value('deadlineDate') || value('deadlineLabel'))) { $('#form-error').textContent = '期限日・説明を保存するには期限の種類を選んでください。'; return; }
  const now = new Date().toISOString();
  const task = { id: value('id'), project: value('project'), title: value('title'), status: value('status'), nextAction: value('nextAction'), owner: value('owner'), deadline: value('deadlineKind') ? { kind: value('deadlineKind'), date: value('deadlineDate') || null, label: value('deadlineLabel') } : null, updatedAt: now, verifiedAt: f.elements.confirm.checked ? now : state.editing?.verifiedAt || null, sourceUrl: value('sourceUrl') || null, progressThread: value('progressThread') || null, progressRef: state.editing?.progressRef || null, notes: value('notes'), completionNote: value('completionNote') };
  $('#save').disabled = true; $('#form-error').textContent = '';
  try {
    const r = await fetch('/api/tasks', { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ revision: state.revision, task, create: !state.editing, confirm: f.elements.confirm.checked, reason: value('reason') }) });
    const data = await r.json(); if (!r.ok) throw new Error(data.error);
    state.data = data; state.loadedAt = new Date().toISOString(); $('#editor').close(); render();
  } catch (e) { $('#form-error').textContent = e.message; }
  finally { $('#save').disabled = false; }
});
for (const id of ['search', 'status', 'sort', 'completed', 'stale', 'overdue']) $(`#${id}`).addEventListener(id === 'search' ? 'input' : 'change', () => { if (id === 'status' && $('#status').value === '完了') $('#completed').checked = true; if (state.data) renderList(); });
function reset() { state.project = ''; $('#search').value = ''; $('#status').value = ''; $('#completed').checked = false; $('#stale').checked = false; $('#overdue').checked = false; $('#sort').value = 'priority'; if (state.data) { updateNav(); renderList(); } }
$('#reset').onclick = reset;
for (const btn of document.querySelectorAll('[data-summary]')) btn.onclick = () => { if (!state.data) return; reset(); const s = btn.dataset.summary; if (s === 'stale') $('#stale').checked = true; else if (s !== 'all') $('#status').value = s; renderList(); };
$('#reload').onclick = load; $('#add').onclick = () => editTask();
$('#close').onclick = $('#cancel').onclick = () => $('#editor').close();
$('#editor').addEventListener('keydown', event => {
  if (event.key !== 'Tab') return;
  const controls = [...event.currentTarget.querySelectorAll('button, input, select, textarea, a[href]')].filter(e => !e.disabled && e.getClientRects().length);
  const first = controls[0], last = controls.at(-1);
  if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last.focus(); }
  else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first.focus(); }
});
$('#export').onclick = () => { if (!state.data) return; const url = URL.createObjectURL(new Blob([JSON.stringify(state.data, null, 2) + '\n'], { type: 'application/json' })); const a = el('a', { href: url, download: `task-desk-r${state.data.revision}.json` }); a.click(); setTimeout(() => URL.revokeObjectURL(url), 1000); };
$('#add').disabled = true; $('#export').disabled = true;
load();
