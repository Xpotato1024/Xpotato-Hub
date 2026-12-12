import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import * as xdgCore from '../../third_party/xdg-core/src/index.mjs';
import * as assignment from '../../apps/local-hub/domain/assignment-advisor.mjs';
import * as delegated from '../../apps/local-hub/domain/delegated-execution-evidence.mjs';
import { checkedXdgCoreAssets } from './xdg-core-assets.mjs';

test('Hub loads the pinned XDG functions without replacing their implementation', () => {
  for (const [name, fn] of Object.entries({ ...assignment, ...delegated })) assert.equal(fn, xdgCore[name]);
});

test('SEA asset integrity covers all public pack code and both notices', () => {
  const assets = checkedXdgCoreAssets();
  const read = path => readFileSync(new URL(path, import.meta.url), 'utf8');
  assert.ok(assets.includes('third_party/xdg-core/src/review-evidence.mjs'));
  assert.ok(assets.includes('third_party/xdg-core/licenses/hub/NOTICE'));
  assert.match(read('./build.mjs'), /\.\.\.checkedXdgCoreAssets\(\)/);
  const installer = read('./windows/hub.iss');
  for (const file of ['LICENSE', 'NOTICE', 'PROVENANCE.json', 'SOURCE.json', 'licenses/hub/LICENSE', 'licenses/hub/NOTICE']) {
    assert.ok(installer.includes('third_party\\xdg-core\\' + file.replaceAll('/', '\\')));
  }
});
