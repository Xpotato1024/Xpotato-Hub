import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { readCiJobObservation } from '../../apps/local-hub/ci-observation-reader.mjs';

test('SEA manifest includes the GitHub adapter and its CI observation reader', async () => {
  const build = readFileSync(new URL('./build.mjs', import.meta.url), 'utf8');
  const adapter = readFileSync(new URL('../../project-overview/adapters/github-readonly.mjs', import.meta.url), 'utf8');
  assert.match(adapter, /from ["']\.\.\/\.\.\/apps\/local-hub\/ci-observation-reader\.mjs["']/);
  for (const path of ['project-overview/adapters/github-readonly.mjs', 'apps/local-hub/ci-observation-reader.mjs']) {
    assert.ok(build.includes(`'${path}'`), path);
  }
  assert.deepEqual(await readCiJobObservation(), { status: 'invalid' });
});
