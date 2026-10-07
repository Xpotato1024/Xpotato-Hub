import { readdir, readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { join, extname } from 'node:path';
const root = fileURLToPath(new URL('../', import.meta.url));
const decoder = new TextDecoder('utf-8', { fatal: true });
let count = 0;
async function check(dir) {
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    if (['.git', 'runtime', 'qa', 'backups', 'node_modules'].includes(entry.name)) continue;
    const path = join(dir, entry.name);
    if (entry.isDirectory()) await check(path);
    else if (['.md', '.mjs', '.json', '.html', '.css'].includes(extname(path))) {
      const bytes = await readFile(path); const text = decoder.decode(bytes);
      if (bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) throw new Error(`BOM: ${path}`);
      if (text.includes('\uFFFD') || text.includes('\r') || /[\t ]+$/m.test(text) || !text.endsWith('\n')) throw new Error(`text hygiene: ${path}`);
      count++;
    }
  }
}
await check(root); console.log(`UTF-8 / LF / no BOM / whitespace: ${count} files OK`);
