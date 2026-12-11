import { readFile, writeFile, rename, mkdir, open, stat, unlink } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { isLocalIntakePlan } from '../domain/intake-formalize-plan.mjs';
import { validateData, validateTask } from '../../../public/model.mjs';
import { compareHistoryKeys, HISTORY_PAGE_SIZE, historyPage, normalizeHistoryEvent } from '../../../project-overview/domain/history.mjs';
import { validateWorkflow, applyCommand, appendEvent, ensureWorkflow, localHuman, authorize, digest, fail } from '../domain/workflow.mjs';

function parseData(text) {
  const data = JSON.parse(text);
  const errors = validateData(data);
  if (errors.length) throw new Error(errors.join('\n'));
  validateWorkflow(data);
  return data;
}

export async function loadData(path) {
  return parseData(await readFile(path, 'utf8'));
}

export function localProjectId(project) {
  return 'hub-project-' + createHash('sha256').update(project).digest('hex');
}

function buildTaskHistoryIndex(data) {
  const tasks = new Map();
  for (const { id, project } of data.tasks) {
    if (!tasks.has(id)) tasks.set(id, { project, projectId: localProjectId(project), rows: [] });
  }
  for (const entry of data.history) {
    const task = tasks.get(entry?.after?.id);
    if (!task || entry.after.project !== task.project) continue;
    const key = { at: Date.parse(entry.at), seq: entry.revision };
    if (!Number.isSafeInteger(key.at) || !Number.isSafeInteger(key.seq) || key.seq < 1) continue;
    task.rows.push({ ...key, reason: entry.reason });
  }
  for (const { rows } of tasks.values()) rows.sort((a, b) => compareHistoryKeys(b, a));
  return tasks;
}

function firstHistoryRow(rows, matches) {
  let low = 0;
  let high = rows.length;
  while (low < high) {
    const mid = low + Math.floor((high - low) / 2);
    if (matches(rows[mid])) high = mid;
    else low = mid + 1;
  }
  return low;
}

function indexedTaskHistoryPage(tasks, request) {
  const { projectId, taskId, from, since, before } = request;
  const task = tasks.get(taskId);
  if (!task || task.projectId !== projectId) return null;

  const { rows } = task;
  const start = before ? firstHistoryRow(rows, row => compareHistoryKeys(row, before) < 0) : 0;
  const end = firstHistoryRow(rows, row => row.at < from ||
    (since && compareHistoryKeys(row, since) <= 0));
  const pageRows = rows.slice(start, Math.min(end, start + HISTORY_PAGE_SIZE + 1));
  return historyPage(request, pageRows.map(({ at, seq, reason }) => normalizeHistoryEvent({
    projectId, seq, at, kind: 'change', taskIds: [taskId],
    title: (typeof reason === 'string' && reason.trim().slice(0, 1024)) || 'タスクを更新',
  })));
}

export function taskHistoryPage(data, request) {
  // 呼び出し元が変更できるデータには索引を使い回さない。
  return indexedTaskHistoryPage(buildTaskHistoryIndex(data), request);
}

function sameLedger(a, b) {
  return a.dev === b.dev && a.ino === b.ino && a.size === b.size
    && a.mtimeNs === b.mtimeNs && a.ctimeNs === b.ctimeNs;
}

export function createTaskHistoryReader(path) {
  let snapshot;
  let rebuilding;

  async function rebuild() {
    const file = await open(path, 'r');
    try {
      const identity = await file.stat({ bigint: true });
      if (!identity.isFile()) throw new Error('原本が通常のファイルではありません');
      if (snapshot && sameLedger(identity, snapshot.identity)) return;
      const text = await file.readFile('utf8');
      if (!sameLedger(identity, await file.stat({ bigint: true }))
        || !sameLedger(identity, await stat(path, { bigint: true }))) return;
      const index = buildTaskHistoryIndex(parseData(text));
      snapshot = { identity, page: request => indexedTaskHistoryPage(index, request) };
    } finally {
      await file.close();
    }
  }

  return async function readHistory() {
    // 再構築を共有した場合も、この要求で原本の識別情報を確かめる。
    for (let attempt = 0; attempt <= 3; attempt++) {
      const identity = await stat(path, { bigint: true });
      if (snapshot && sameLedger(identity, snapshot.identity)) return snapshot.page;
      if (attempt === 3) break;
      rebuilding ??= rebuild().finally(() => { rebuilding = undefined; });
      await rebuilding;
    }
    throw new Error('原本の置換が続いているため履歴を読み込めませんでした');
  };
}

export async function writeData(path, data) {
  const errors = validateData(data);
  if (errors.length) throw new Error(errors.join('\n'));
  validateWorkflow(data);
  await mkdir(dirname(path), { recursive: true });
  const tmp = `${path}.${randomUUID()}.tmp`;
  let handle;
  try {
    handle = await open(tmp, 'wx');
    await handle.writeFile(JSON.stringify(data, null, 2) + '\n', 'utf8');
    await handle.sync(); await handle.close(); handle = null;
    await rename(tmp, path);
  } finally { await handle?.close(); await unlink(tmp).catch(e => { if (e.code !== 'ENOENT') throw e; }); }
}
// Cross-process exclusive creation. A crashed process leaves a fail-closed lock;
// there is deliberately no time-based deletion or automatic takeover.
export async function transaction(path, operation) {
  await mkdir(dirname(path), { recursive: true });
  let lock;
  try { lock = await open(`${path}.lock`, 'wx'); }
  catch (e) { if (e.code === 'EEXIST') fail('原本がロックされています。再読込してください。残留lockは所有process停止を確認してから手動回復', 409); throw e; }
  try {
    await lock.writeFile(JSON.stringify({ pid: process.pid, at: new Date().toISOString() }) + '\n', 'utf8'); await lock.sync();
    const before = await loadData(path), data = structuredClone(before);
    const result = await operation(data);
    if (result.replay) return { data: before, receipt: result.receipt, replay: true };
    const at = result.at ?? new Date().toISOString();
    data.revision++; data.updatedAt = at;
    data.history.push({ revision: data.revision, at, reason: result.reason, before: result.before, after: result.after, ...(result.actorId ? { actorId: result.actorId, operation: result.operation } : {}), ...(result.executionAfter ? { executionBefore: result.executionBefore, executionAfter: result.executionAfter } : {}) });
    appendEvent(data, result.eventName, result.taskId, at, result.operation, result.actorId);
    const errors = validateData(data); if (errors.length) fail(errors.join('\n'));
    validateWorkflow(data);
    const backupDir = join(dirname(path), 'backups'); await mkdir(backupDir, { recursive: true });
    await writeFile(join(backupDir, `revision-${before.revision}-${randomUUID()}.json`), JSON.stringify(before, null, 2) + '\n', { encoding: 'utf8', flag: 'wx', flush: true });
    await writeData(path, data);
    return { data, receipt: result.receipt ?? null, replay: false };
  } finally { await lock.close(); await unlink(`${path}.lock`); }
}
export async function execute(path, request, actor = localHuman, options = {}) {
  return transaction(path, data => {
    const now = options.now ? new Date(options.now) : new Date();
    const result = applyCommand(data, request, actor, now);
    const task = data.tasks.find(t => t.id === request.taskId);
    return { ...result, executionBefore: result.before, executionAfter: result.after, before: structuredClone(task), after: structuredClone(task), reason: request.reason, at: now.toISOString(), eventName: 'hub.execution.changed', taskId: request.taskId, actorId: actor.id, operation: request.operation };
  });
}
// Trusted in-process intake boundary only. Does not start or register execution.
export async function writeFormalIntakeTask(path, {plan, projection, recheck}) {
  if (!isLocalIntakePlan(plan) || typeof recheck !== 'function') fail('intake-proof-required', 403);
  const binding = plan.receipt;
  if (!projection || Object.keys(projection).sort().join(',') !== 'nextAction,owner,project,title' ||
      Object.values(projection).some(value => typeof value !== 'string') ||
      digest(projection) !== binding.projectionDigest ||
      !/^intake-create-[a-f0-9]{32}$/.test(binding.commandId) ||
      !/^intake-task-[a-f0-9]{32}$/.test(binding.taskId)) fail('intake-binding-invalid');
  const display = Object.freeze({...projection});
  return transaction(path, async data => {
    // The adapter must verify its exclusive reservation, target and restore fence.
    if (await recheck(plan, data.revision, structuredClone(data)) !== true) fail('intake-continuity-not-verified', 409);
    const w = ensureWorkflow(data);
    const old = w.commands.find(c => c.commandId === binding.commandId || c.formalization && c.taskId === binding.taskId);
    if (old) {
      if (old.formalization !== true || old.taskId !== binding.taskId || old.commandId !== binding.commandId ||
          old.operation !== 'task.create' || old.hash !== digest(binding) ||
          !data.tasks.some(task => task.id === binding.taskId)) fail('intake-receipt-conflict', 409);
      return {replay:true,receipt:old};
    }
    if (data.revision !== plan.expectedLedgerRevision) fail('intake-ledger-version-conflict', 409);
    if (data.tasks.some(task => task.id === binding.taskId)) fail('intake-task-id-in-use', 409);
    const at = new Date().toISOString();
    const task = {id:binding.taskId,...display,status:'未確認',deadline:null,updatedAt:at,verifiedAt:null,
      sourceUrl:null,progressThread:null,progressRef:null,notes:'',completionNote:''};
    const errors = validateTask(task);
    if (errors.length) fail(errors.join('\n'));
    const receipt = {actorId:localHuman.id, commandId:binding.commandId, hash:digest(binding),
      revision:data.revision + 1, at, taskId:task.id, operation:'task.create', runId:null, fence:null, formalization:true};
    data.tasks.push(task);
    w.commands.push(receipt);
    return {receipt, at, reason:'起票候補を正式登録', before:null, after:task, eventName:'hub.task.changed',
      taskId:task.id, actorId:localHuman.id, operation:'task.create'};
  });
}

export async function mutate(path, request, actor = localHuman) {
  const result = await transaction(path, data => {
    authorize(actor, request.task?.id);
    if (actor.kind !== 'human') fail('業務状態と根拠の変更は本人の明示操作が必要です', 403);
    const allowed = ['revision', 'task', 'create', 'confirm', 'reason', 'commandId'];
    if (Object.keys(request).some(k => !allowed.includes(k))) fail('不明な更新項目があります');
    if (request.commandId?.startsWith?.('intake-create-') ||
        request.create === true && request.task?.id?.startsWith?.('intake-task-')) fail('intake専用の識別子です', 403);
    if (request.commandId !== undefined && !/^[a-zA-Z0-9][a-zA-Z0-9_.:-]{1,99}$/.test(request.commandId)) fail('commandIdの形式が不正です');
    // These timestamps are assigned by the server, not caller authority. Exclude
    // them from retry identity so a lost response can be resent without a conflict.
    const semantic = structuredClone(request); if (semantic.task) { delete semantic.task.updatedAt; delete semantic.task.verifiedAt; }
    const hash = digest(semantic), w = ensureWorkflow(data);
    const previous = w.commands.find(c => c.actorId === actor.id && c.commandId === request.commandId);
    if (request.commandId && previous) { if (previous.hash !== hash) fail('commandIdの内容が異なります', 409); return { replay: true, receipt: previous }; }
    if (request.revision !== data.revision) fail('別の更新があります。再読込してから保存してください', 409);
    if (typeof request.reason !== 'string' || !request.reason.trim() || request.reason.length > 2000) fail('更新理由は1〜2000文字で入力してください');
    const errors = validateTask(request.task); if (errors.length) fail(errors.join('\n'));
    const at = new Date().toISOString(), task = structuredClone(request.task);
    const index = data.tasks.findIndex(t => t.id === task.id);
    if (request.create === true && index !== -1) fail('idが既に登録されています');
    if (request.create !== true && index === -1) fail('対象タスクがありません');
    const before = index < 0 ? null : structuredClone(data.tasks[index]);
    task.updatedAt = at; task.verifiedAt = request.confirm === true ? at : before?.verifiedAt ?? null;
    const finalErrors = validateTask(task); if (finalErrors.length) fail(finalErrors.join('\n'));
    if (index < 0) data.tasks.push(task); else data.tasks[index] = task;
    let receipt = null;
    if (request.commandId) {
      receipt = { actorId: actor.id, commandId: request.commandId, hash, revision: data.revision + 1, at, taskId: task.id, operation: request.create ? 'task.create' : 'task.update', runId: null, fence: null };
      w.commands.push(receipt);
    }
    return { receipt, at, reason: request.reason.trim(), before, after: task, eventName: 'hub.task.changed', taskId: task.id, actorId: actor.id, operation: request.create ? 'task.create' : 'task.update' };
  });
  return result.data;
}

function hasExactKeys(value, keys) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    && Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));
}

export async function patchTask(path, id, request) {
  if (!hasExactKeys(request, ['revision', 'changes', 'reason'])) {
    fail('更新にはrevision、changes、reasonが必要です。ほかの項目は指定できません');
  }
  const { revision, changes, reason } = request;
  if (!Number.isSafeInteger(revision) || revision < 1) fail('revisionは正の整数で指定してください');
  if (!hasExactKeys(changes, ['status', 'owner', 'nextAction'])) {
    fail('changesにはstatus、owner、nextActionをすべて指定してください。ほかの項目は指定できません');
  }
  if (typeof reason !== 'string' || !reason.trim() || reason.length > 2000) fail('更新理由は1〜2000文字で入力してください');

  const result = await transaction(path, data => {
    authorize(localHuman, id);
    const index = data.tasks.findIndex(task => task.id === id);
    if (index === -1) fail('対象タスクがありません', 404);
    if (revision !== data.revision) fail('別の更新があります。再読込してから保存してください', 409);
    const before = data.tasks[index];
    const { status, owner, nextAction } = changes;
    if (status === '完了' && before.status !== '完了') fail('この編集では状態を完了に変更できません');
    const at = new Date().toISOString();
    const task = { ...before, status, owner, nextAction, updatedAt: at };
    const errors = validateTask(task);
    if (errors.length) fail(errors.join('\n'));
    data.tasks[index] = task;
    return {
      reason: reason.trim(), before, after: task, at, eventName: 'hub.task.changed',
      taskId: id, actorId: localHuman.id, operation: 'task.update',
    };
  });
  return { revision: result.data.revision };
}
