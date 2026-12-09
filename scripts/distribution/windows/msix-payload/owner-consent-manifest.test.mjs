import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readdirSync, readFileSync } from 'node:fs';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const directory = new URL('./', import.meta.url);
const generator = fileURLToPath(new URL('owner-consent-manifest.mjs', directory));
const publisher = 'CN=Xpotato Owner Consent CI-01234567-89ab-4def-8123-456789abcdef';

function generate(...args) {
  return spawnSync(process.execPath, [generator, ...args], { encoding: 'utf8' });
}

test('generates only OwnerConsent and preserves the product manifest', () => {
  const manifests = readdirSync(directory, { withFileTypes: true })
    .filter(entry => entry.isFile() && /manifest.*\.xml(?:\.|$)/i.test(entry.name))
    .map(entry => new URL(encodeURIComponent(entry.name), directory));
  const product = manifests.find(path => readFileSync(path, 'utf8').includes('Publisher="@PUBLISHER@"'));
  assert.ok(product, 'Product manifest template must exist beside the fixture generator');
  const before = readFileSync(product);
  assert.deepEqual([...before.toString().matchAll(/<Application Id="([^"]+)"/g)].map(match => match[1]), ['Hub', 'Runner']);

  const result = generate(publisher);
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stderr, '');
  assert.ok(result.stdout.includes(`<Identity Name="Xpotato.HubRunner.Runtime" Publisher="${publisher}"`));
  const applications = result.stdout.match(/<Application\b[^>]*>/g);
  assert.equal(applications?.length, 1);
  assert.match(applications[0], /^<Application Id="OwnerConsent" Executable="HubBoot\.exe"\s/);
  assert.deepEqual(readFileSync(product), before);
});

test('rejects other subjects, XML injection, and extra arguments without emitting XML', () => {
  for (const args of [
    [],
    ['CN=Xpotato'],
    ['CN=Xpotato Owner Consent CI'],
    [publisher.replace('-4def-', '-5def-')],
    [`${publisher}\n`],
    [`${publisher}"><Application Id="Unrestricted"/>`],
    [publisher, 'Unrestricted'],
  ]) {
    const result = generate(...args);
    assert.ifError(result.error);
    assert.equal(result.status, 1);
    assert.equal(result.stdout, '');
  }
});
