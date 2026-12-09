import { resolve } from 'node:path';
import { constants } from 'node:fs';
import { lstat, open, readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { loadData, mutate } from '../apps/local-hub/storage/store.mjs';
const path = fileURLToPath(new URL('../runtime/data/tasks.json', import.meta.url));
const [command, ...args] = process.argv.slice(2);
const [input] = args;
try {
  if (command === 'validate-backup') {
    const windows = process.platform === 'win32';
    const localPart = windows ? input?.replace(/^[a-z]:(?=[\\/])/i, '') : input;
    if (args.length !== 1 || !input.trim()
        || /^[a-z][a-z\d+.-]*:\/\//i.test(input) || /^[a-z][a-z\d+.-]*:/i.test(localPart)
        || /^[\\/]{2}/.test(input) || /^[\\/](?:\?\?|device|dosdevices|global\?\?)(?:[\\/]|$)/i.test(input)
        || (windows && (localPart.includes(':')
          || /(?:^|[\\/])(?:con|prn|aux|nul|conin\$|conout\$|(?:com|lpt)[1-9¹²³]) *(?:[.\\/]|$)/i.test(localPart)))) {
      throw new Error('使い方: node scripts/data.mjs validate-backup <backup-json>（ローカルパスを1つ指定）');
    }
    let data;
    try {
      const filename = resolve(input);
      const entry = await lstat(filename, { bigint: true });
      if (!entry.isFile()) throw new Error('通常ファイルが必要です。');
      const flags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);
      const handle = await open(filename, flags);
      try {
        const opened = await handle.stat({ bigint: true });
        if (!opened.isFile() || opened.dev !== entry.dev || opened.ino !== entry.ino) {
          throw new Error('検査した通常ファイルを開けませんでした。');
        }
        data = await loadData(handle);
      } finally {
        await handle.close();
      }
    } catch (e) {
      if (e.code === 'ENOENT') throw new Error('バックアップファイルが見つかりません。');
      throw new Error('バックアップを読み込めないか、JSONデータが不正です。');
    }
    console.log(`OK: ${data.tasks.length} tasks / revision ${data.revision} / ${data.history.length} history entries`);
  } else if (command === 'validate') { const data = await loadData(path); console.log(`OK: ${data.tasks.length} tasks / revision ${data.revision} / ${data.history.length} history entries`); }
  else if (command === 'update' && input) { const request = JSON.parse(await readFile(resolve(input), 'utf8')); const data = await mutate(path, request); console.log(`Saved revision ${data.revision}`); }
  else if (command === 'history') { const data = await loadData(path); console.log(JSON.stringify(data.history, null, 2)); }
  else throw new Error('使い方: node scripts/data.mjs validate | history | validate-backup <backup-json> | update request.json (サーバー停止中のみ)');
} catch (e) { console.error(e.message); process.exitCode = 1; }
