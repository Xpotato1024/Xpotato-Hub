import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { taskKeys, validateTask } from '../public/model.mjs';
const port = Number(process.env.TASK_DESK_PORT || 4317);
if (!Number.isInteger(port) || port < 1024 || port > 65535) throw new Error('TASK_DESK_PORTは1024〜65535');
const origin = `http://localhost:${port}`;
const editable = taskKeys.filter(k => !['id', 'updatedAt', 'verifiedAt'].includes(k));
async function current() {
  const response = await fetch(`${origin}/api/tasks`);
  const data = await response.json();
  if (!response.ok) throw new Error(data.error || `HTTP ${response.status}`);
  return data;
}
try {
  const [input] = process.argv.slice(2);
  let data = await current();
  if (input === 'revision') { console.log(data.revision); process.exit(0); }
  if (!input) throw new Error('使い方: node scripts/report.mjs revision | report.json');
  const report = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(await readFile(resolve(input))));
  if (!Number.isSafeInteger(report.baseRevision) || !Array.isArray(report.updates) || !report.updates.length || report.updates.length > 50) throw new Error('baseRevisionと1〜50件のupdatesが必要です');
  if (report.baseRevision !== data.revision) throw new Error(`revision不一致: file ${report.baseRevision} / current ${data.revision}。最新の原本と報告を確認して作り直してください`);
  const ids = new Set();
  for (const update of report.updates) {
    if (!update || typeof update.id !== 'string' || ids.has(update.id) || typeof update.reason !== 'string' || !update.reason.trim() || update.reason.length > 2000 || typeof update.confirm !== 'boolean' || !update.changes || typeof update.changes !== 'object' || Array.isArray(update.changes) || !Object.keys(update.changes).length || Object.keys(update.changes).some(k => !editable.includes(k))) throw new Error('updatesは重複しないid、編集可能項目のchanges、reason、booleanのconfirmが必要です');
    ids.add(update.id);
    const before = data.tasks.find(t => t.id === update.id);
    if (!before) throw new Error(`対象なし: ${update.id}`);
    const task = { ...before, ...update.changes, ...(update.confirm ? { verifiedAt: new Date().toISOString() } : {}) };
    const errors = validateTask(task); if (errors.length) throw new Error(`${update.id}: ${errors.join(' / ')}`);
  }
  let expected = report.baseRevision;
  for (const update of report.updates) {
    data = await current();
    if (data.revision !== expected) throw new Error(`更新競合: expected ${expected} / current ${data.revision}。保存済み分は履歴に残っています`);
    const before = data.tasks.find(t => t.id === update.id);
    const task = { ...before, ...update.changes, ...(update.confirm ? { verifiedAt: new Date().toISOString() } : {}) };
    const response = await fetch(`${origin}/api/tasks`, { method: 'PUT', headers: { 'Content-Type': 'application/json', Origin: origin }, body: JSON.stringify({ revision: expected, task, reason: update.reason, confirm: update.confirm }) });
    const saved = await response.json(); if (!response.ok) throw new Error(saved.error || `HTTP ${response.status}`);
    expected = saved.revision;
    console.log(`Saved ${update.id}: revision ${expected}`);
  }
  console.log(`Done: revision ${expected}`);
} catch (error) { console.error(error.message); process.exitCode = 1; }
