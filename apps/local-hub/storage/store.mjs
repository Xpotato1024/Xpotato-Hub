import { readFile, writeFile, rename, mkdir, open, unlink } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { isLocalIntakePlan } from '../domain/intake-formalize-plan.mjs';
import { validateData, validateTask } from '../../../public/model.mjs';
import { validateWorkflow, applyCommand, appendEvent, ensureWorkflow, localHuman, authorize, digest, fail } from '../domain/workflow.mjs';

export async function loadData(path) {
  const data = JSON.parse(await readFile(path, 'utf8'));
  const errors = validateData(data);
  if (errors.length) throw new Error(errors.join('\n'));
  validateWorkflow(data);
  return data;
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
