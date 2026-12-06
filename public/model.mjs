export const statuses = ['作業中', '本人待ち', '判断待ち', '準備済', '未確認', '保留', '稼働中', '完了'];
export const taskKeys = ['id', 'project', 'title', 'status', 'nextAction', 'owner', 'deadline', 'updatedAt', 'verifiedAt', 'sourceUrl', 'progressThread', 'progressRef', 'notes', 'completionNote'];
export function evidenceReviewExpired(run, now) {
  return now >= Math.min(run.evidenceApproval.plan.expiresAt, Date.parse(run.leaseUntil));
}
export function safeUrl(value) {
  if (!value) return true;
  try { const u = new URL(value); return ['https:', 'http:'].includes(u.protocol) && !u.username && !u.password; } catch { return false; }
}
export function isLocalReviewRepo(value) {
  return typeof value === 'string' && /^[a-z0-9](?:[a-z0-9]|-(?=[a-z0-9])){0,38}\/(?!\.{1,2}$)[a-z0-9_.-]{1,100}$/i.test(value);
}
export function localReviewPullNumber(sourceUrl, repository) {
  if (!isLocalReviewRepo(repository) || typeof sourceUrl !== 'string') return null;
  const prefix = `https://github.com/${repository}/pull/`;
  if (!sourceUrl.startsWith(prefix)) return null;
  const suffix = sourceUrl.slice(prefix.length);
  const number = Number(suffix);
  return Number.isSafeInteger(number) && number > 0 && String(number) === suffix ? number : null;
}
export function localReviewHref(task, repository) {
  const number = localReviewPullNumber(task.sourceUrl, repository);
  if (number === null || typeof task.id !== 'string' || !/^[a-z0-9][a-z0-9-]{1,79}$/.test(task.id)) return null;
  return `/local-review/review.html?source=github&pr=${number}&task=${task.id}`;
}
function iso(value) { return typeof value === 'string' && /^\d{4}-\d{2}-\d{2}T/.test(value) && Number.isFinite(Date.parse(value)); }
export function validateTask(t) {
  const errors = [];
  if (!t || typeof t !== 'object' || Array.isArray(t)) return ['タスクはオブジェクトが必要です'];
  for (const key of Object.keys(t)) if (!taskKeys.includes(key)) errors.push(`未知の項目: ${key}`);
  if (!/^[a-z0-9][a-z0-9-]{1,79}$/.test(t.id || '')) errors.push('id は英小文字・数字・ハイフンで2〜80文字');
  for (const key of ['project', 'title', 'nextAction', 'owner']) if (typeof t[key] !== 'string' || !t[key].trim() || t[key].length > 2000) errors.push(`${key} は1〜2000文字`);
  if (!statuses.includes(t.status)) errors.push('不正なステータス');
  if (t.progressRef !== null) {
    const p = t.progressRef;
    if (!p || typeof p !== 'object' || Object.keys(p).some(k => !['taskId', 'taskLabel', 'slackWorkspace', 'slackChannel', 'slackRoot'].includes(k)) || !['taskId', 'taskLabel', 'slackWorkspace', 'slackChannel', 'slackRoot'].every(k => typeof p[k] === 'string' && p[k].length > 0 && p[k].length <= 200)) errors.push('進捗参照IDの形式が不正です');
  }
  for (const key of ['notes', 'completionNote']) if (typeof t[key] !== 'string' || t[key].length > 6000) errors.push(`${key} は6000文字以内`);
  for (const key of ['sourceUrl', 'progressThread']) if (!(t[key] === null || (typeof t[key] === 'string' && t[key].length <= 2000 && safeUrl(t[key])))) errors.push(`${key} は安全なURLまたはnull`);
  if (!iso(t.updatedAt)) errors.push('updatedAt はISO日時');
  if (t.verifiedAt !== null && !iso(t.verifiedAt)) errors.push('verifiedAt はISO日時またはnull');
  if (t.verifiedAt && Date.parse(t.verifiedAt) > Date.now() + 60000) errors.push('最終確認日時は未来にできません');
  if (t.status === '完了' && (!t.verifiedAt || !t.completionNote?.trim())) errors.push('完了には最終確認日時と完了根拠が必要です');
  if (t.deadline !== null) {
    const d = t.deadline;
    if (!d || typeof d !== 'object' || !['正式', '自主目標', '候補'].includes(d.kind) || typeof d.label !== 'string' || !d.label.trim() || d.label.length > 200) errors.push('期限には種類と説明が必要です');
    if (d && Object.keys(d).some(k => !['kind', 'date', 'label'].includes(k))) errors.push('未知の期限項目');
    if (d?.date !== null && (typeof d?.date !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(d.date) || !Number.isFinite(Date.parse(d.date)) || new Date(d.date).toISOString().slice(0, 10) !== d.date)) errors.push('期限日は実在するYYYY-MM-DDまたはnull');
  }
  return errors;
}
export function validateData(data) {
  if (!data || data.schemaVersion !== 1 || !Number.isSafeInteger(data.revision) || data.revision < 1 || !Array.isArray(data.tasks) || !Array.isArray(data.history) || !iso(data.seededAt) || !iso(data.updatedAt) || typeof data.sourceNote !== 'string' || !safeUrl(data.sourceThread)) return ['原本の形式が不正です'];
  const errors = [], ids = new Set();
  if (data.tasks.length > 1000) errors.push('タスク上限1000件');
  for (const t of data.tasks) {
    errors.push(...validateTask(t).map(e => `${t?.id || '?'}: ${e}`));
    if (t && ids.has(t.id)) errors.push(`id重複: ${t.id}`);
    if (t) ids.add(t.id);
  }
  if (data.history.length > 10000) errors.push('履歴上限10000件');
  for (const h of data.history) if (!h || !Number.isSafeInteger(h.revision) || !iso(h.at) || typeof h.reason !== 'string' || !h.reason.trim() || (h.before !== null && validateTask(h.before).length) || (h.after !== null && validateTask(h.after).length)) errors.push('履歴の形式が不正です');
  return errors;
}
export function stale(t, now = Date.now()) { return !t.verifiedAt || now - Date.parse(t.verifiedAt) >= 7 * 86400000; }
export function dayJst(now = new Date()) { return new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Tokyo', year: 'numeric', month: '2-digit', day: '2-digit' }).format(now); }
export function overdue(t, today = dayJst()) { return t.status !== '完了' && !!t.deadline?.date && t.deadline.date < today; }
export function filterTasks(tasks, filters = {}) {
  const q = (filters.q || '').normalize('NFKC').toLocaleLowerCase();
  return tasks.filter(t => (!filters.project || t.project === filters.project) && (!filters.status || t.status === filters.status) && (filters.completed || t.status !== '完了') && (!filters.stale || stale(t)) && (!filters.overdue || overdue(t)) && (!q || [t.id, t.project, t.title, t.nextAction, t.owner, t.notes, t.deadline?.label].join(' ').normalize('NFKC').toLocaleLowerCase().includes(q)));
}
export function sortTasks(tasks, by = 'priority') {
  const rank = { '本人待ち': 0, '判断待ち': 1, '未確認': 2, '作業中': 3, '準備済': 4, '保留': 5, '稼働中': 6, '完了': 7 };
  return [...tasks].sort((a, b) => {
    if (by === 'project') return a.project.localeCompare(b.project, 'ja') || a.title.localeCompare(b.title, 'ja');
    if (by === 'updated') return b.updatedAt.localeCompare(a.updatedAt);
    if (by === 'deadline') return (a.deadline?.date || '9999').localeCompare(b.deadline?.date || '9999');
    return rank[a.status] - rank[b.status] || (a.deadline?.date || '9999').localeCompare(b.deadline?.date || '9999') || a.project.localeCompare(b.project, 'ja');
  });
}

// Project summaries describe the stored rows; no inferred project status or priority.
export function projectSummaries(tasks) {
  const projects = [...new Set(tasks.map(t => t.project))];
  return projects.map(project => {
    const rows = tasks.filter(t => t.project === project), open = rows.filter(t => t.status !== '完了');
    return { project, total: rows.length, open: open.length, counts: Object.fromEntries(statuses.map(status => [status, rows.filter(t => t.status === status).length])), nextAction: open[0]?.nextAction || null };
  });
}
