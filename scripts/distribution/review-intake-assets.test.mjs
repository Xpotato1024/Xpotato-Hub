import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, posix } from 'node:path';
import test from 'node:test';

const repo = new URL('../../', import.meta.url);
const read = path => readFileSync(new URL(path, repo), 'utf8');

test('SEA manifest includes the direct optional review intake module graph', () => {
  const manifest = read('scripts/distribution/build.mjs');
  const nodes = [
    'apps/local-hub/trusted-review-ingress.mjs',
    'apps/local-hub/registered-review-lifecycle.mjs',
    'apps/local-hub/review-intake.mjs',
    'apps/local-hub/supervised-correction.mjs',
  ];
  for (const node of nodes) {
    assert.ok(manifest.includes(`'${node}'`), `SEA requires ${node}`);
    for (const match of read(node).matchAll(/^import\s+.*?\s+from\s+['"](\.[^'"]+)['"];?\s*$/gm)) {
      const dependency = posix.normalize(`${dirname(node).replaceAll('\\', '/')}/${match[1]}`);
      assert.ok(manifest.includes(`'${dependency}'`), `${node} requires ${dependency}`);
    }
  }
});
