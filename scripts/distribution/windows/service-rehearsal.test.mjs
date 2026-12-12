import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

const source = readFileSync(new URL('./service-rehearsal.ps1', import.meta.url), 'utf8');
const layout = readFileSync(new URL('./ServiceLayout.cs', import.meta.url), 'utf8');

test('rehearsal applies the ServiceLayout masks to the corresponding directories', () => {
  const read = layout.match(/const string Read = "\(A;OICI;(0x[0-9a-f]+);;;"/u)?.[1];
  const modify = layout.match(/const string Modify = "\(A;OICI;(0x[0-9a-f]+);;;"/u)?.[1];
  assert.ok(read && modify && read !== modify);
  assert.deepEqual(
    [...source.matchAll(/^\s+New-OwnedDirectory \$(\w+) '(0x[0-9a-f]+)'$/gmu)]
      .map(([, directory, mask]) => [directory, mask]),
    [
      ['installParent', read],
      ['install', read],
      ['dataParent', read],
      ['data', modify],
      ['temp', modify],
    ],
  );
});

test('fixture evidence and ledger checks use the hash of the original bytes', () => {
  assert.ok(source.includes('ReadAllBytes($FixturePath)'));
  assert.ok(source.includes('SHA256]::HashData($inputBytes)'));
  for (const path of ['$ledger', '$backup', '$FixturePath']) {
    assert.ok(source.includes('(Get-Sha ' + path + ') -cne $fixtureHash'));
  }
  assert.ok(source.includes('syntheticFixtureSha256=$fixtureHash'));
});
