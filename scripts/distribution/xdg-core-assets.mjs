import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';

const root = new URL('../../third_party/xdg-core/', import.meta.url);
const digest = data => createHash('sha256').update(data).digest('hex');

export function checkedXdgCoreAssets() {
  const manifest = JSON.parse(readFileSync(new URL('SOURCE.json', root), 'utf8'));
  const files = Object.entries(manifest.files);
  if (!files.length || !('src/index.mjs' in manifest.files)) throw new Error('Missing XDG Core pack source.');
  for (const [file, expected] of files) {
    if (!/^(?:[a-zA-Z0-9_.-]+\/)*[a-zA-Z0-9_.-]+$/.test(file) ||
        file.split('/').some(part => part === '.' || part === '..') ||
        !/^[a-f\d]{64}$/.test(expected) || digest(readFileSync(new URL(file, root))) !== expected) {
      throw new Error('XDG Core pack integrity mismatch.');
    }
  }
  return ['SOURCE.json', ...files.map(([path]) => path)].map(file => 'third_party/xdg-core/' + file);
}
