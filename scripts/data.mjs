import { resolve } from 'node:path';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { loadData, mutate } from '../apps/local-hub/storage/store.mjs';
const path = fileURLToPath(new URL('../runtime/data/tasks.json', import.meta.url));
const [command, input] = process.argv.slice(2);
try {
  if (command === 'validate') { const data = await loadData(path); console.log(`OK: ${data.tasks.length} tasks / revision ${data.revision} / ${data.history.length} history entries`); }
  else if (command === 'update' && input) { const request = JSON.parse(await readFile(resolve(input), 'utf8')); const data = await mutate(path, request); console.log(`Saved revision ${data.revision}`); }
  else if (command === 'history') { const data = await loadData(path); console.log(JSON.stringify(data.history, null, 2)); }
  else throw new Error('使い方: node scripts/data.mjs validate | history | update request.json (サーバー停止中のみ)');
} catch (e) { console.error(e.message); process.exitCode = 1; }
