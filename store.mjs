import { readFile, writeFile, rename, mkdir } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { validateData, validateTask } from './public/model.mjs';
export async function loadData(path) {
  const data = JSON.parse(await readFile(path, 'utf8'));
  const errors = validateData(data);
  if (errors.length) throw new Error(errors.join('\n'));
  return data;
}
export async function writeData(path, data) {
  const errors = validateData(data);
  if (errors.length) throw new Error(errors.join('\n'));
  await mkdir(dirname(path), { recursive: true });
  const tmp = `${path}.${randomUUID()}.tmp`;
  await writeFile(tmp, JSON.stringify(data, null, 2) + '\n', { encoding: 'utf8', flag: 'wx' });
  await rename(tmp, path);
}
export async function mutate(path, request) {
  const data = await loadData(path);
  if (request.revision !== data.revision) { const e = new Error('別の更新があります。再読込してから保存してください'); e.status = 409; throw e; }
  if (typeof request.reason !== 'string' || !request.reason.trim() || request.reason.length > 2000) throw new Error('更新理由を1〜2000文字で入力してください');
  const errors = validateTask(request.task);
  if (errors.length) throw new Error(errors.join('\n'));
  const now = new Date().toISOString();
  const task = structuredClone(request.task);
  const index = data.tasks.findIndex(t => t.id === task.id);
  if (request.create === true && index !== -1) throw new Error('idが既に登録されています');
  if (request.create !== true && index === -1) throw new Error('対象タスクがありません');
  const before = index < 0 ? null : structuredClone(data.tasks[index]);
  task.updatedAt = now;
  if (request.confirm === true) task.verifiedAt = now;
  else task.verifiedAt = before?.verifiedAt ?? null;
  const finalErrors = validateTask(task);
  if (finalErrors.length) throw new Error(finalErrors.join('\n'));
  data.revision++;
  data.updatedAt = now;
  if (index < 0) data.tasks.push(task); else data.tasks[index] = task;
  data.history.push({ revision: data.revision, at: now, reason: request.reason.trim(), before, after: task });
  await mkdir(join(dirname(path), 'backups'), { recursive: true });
  await writeFile(join(dirname(path), 'backups', `revision-${data.revision - 1}-${randomUUID()}.json`), JSON.stringify(await loadData(path), null, 2) + '\n', 'utf8');
  await writeData(path, data);
  return data;
}
