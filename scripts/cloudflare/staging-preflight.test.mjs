import assert from 'node:assert/strict';
import test from 'node:test';
import { validateFixtureConfig } from './staging-preflight.mjs';

const fixture = [
  'name = "xpotato-hub-review-fixture"',
  'main = "worker.mjs"',
  'compatibility_date = "2025-04-01"',
  'workers_dev = false',
  'preview_urls = false',
].join('\n');

test('accepts the fixture with CRLF and TOML comments', () => {
  validateFixtureConfig(`# Worker fixture\r\n${fixture.replaceAll('\n', '\r\n')} # staging only\r\n`);
});

for (const [name, source] of [
  ['workers.dev enabled', fixture.replace('workers_dev = false', 'workers_dev = true')],
  ['preview enabled', fixture.replace('preview_urls = false', 'preview_urls = true')],
  ['missing preview guard', fixture.replace('preview_urls = false', '')],
  ['unexpected entry', fixture.replace('"worker.mjs"', '"../worker.mjs"')],
  ['unexpected Worker name', fixture.replace('xpotato-hub-review-fixture', 'other-worker')],
  ['compatibility date drift', fixture.replace('2025-04-01', '2025-04-02')],
  ['duplicate key', `${fixture}\nworkers_dev = false`],
  ['route', `${fixture}\nroute = "example.com/*"`],
  ['routes', `${fixture}\nroutes = []`],
  ['credentials in vars', `${fixture}\n[vars]\nAPI_TOKEN = "dummy"`],
  ['account selection', `${fixture}\naccount_id = "dummy"`],
  ['D1 binding', `${fixture}\n[[d1_databases]]\nbinding = "DB"`],
  ['environment override', `${fixture}\n[env.staging]\nworkers_dev = true`],
  ['remote binding', `${fixture}\n[[kv_namespaces]]\nremote = true`],
  ['build hook', `${fixture}\n[build]\ncommand = "example"`],
]) {
  test(`rejects ${name}`, () => assert.throws(() => validateFixtureConfig(source), /staging contract|requires/u));
}
