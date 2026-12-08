import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { inflateSync } from 'node:zlib';
import { createProbeLayout } from './build.mjs';

const hubSha256 = '744d2a4dd8cdf776e3e5258236c6ada272939e96d54cd6fb9ffa554bc1bf4689';
const runnerSha256 = '0db607596263e12180a8635f32c06981b078c85ec235a5414b3c9ff8211a296a';
const publisher = 'CN="Probe & Fixture", O=Xpotato Test';

function fixtureProbe(marker) {
  const bytes = Buffer.alloc(128);
  bytes.write('MZ');
  bytes.writeUInt32LE(64, 60);
  bytes.writeUInt32LE(0x4550, 64);
  bytes.writeUInt16LE(0x8664, 68);
  bytes.writeUInt16LE(2, 86);
  bytes.writeUInt16LE(0x20b, 88);
  bytes[127] = marker;
  return bytes;
}

function fixture(options) {
  return createProbeLayout({
    publisher, hub: fixtureProbe(1), hubSha256, runner: fixtureProbe(2), runnerSha256,
    ...options,
  });
}

// Models the signer's subject and payload checks using a fixture identity and fixed pins.
// It returns an attestation label without writing any signature data.
function mockSigner(layout) {
  const xml = layout.get('AppxManifest.xml').toString();
  assert.match(xml, /Publisher="CN=&quot;Probe &amp; Fixture&quot;, O=Xpotato Test"/u);
  assert.equal(createHash('sha256').update(layout.get('HubProbe.exe')).digest('hex'), hubSha256);
  assert.equal(createHash('sha256').update(layout.get('RunnerProbe.exe')).digest('hex'), runnerSha256);
  return 'fixture-attested';
}

test('layout has only the probe files, a distinct identity, and one desktop activation', () => {
  const layout = fixture();
  assert.deepEqual([...layout.keys()].sort(), [
    'AppxManifest.xml', 'HubProbe.exe', 'RunnerProbe.exe',
    'Square150x150Logo.png', 'Square44x44Logo.png', 'StoreLogo.png',
  ]);
  const xml = layout.get('AppxManifest.xml').toString();
  assert.match(xml, /Name="Xpotato\.HubRunner\.ExecutionProbe"/u);
  assert.match(xml, /ProcessorArchitecture="x64"/u);
  assert.match(xml, /Name="Windows\.Desktop" MinVersion="10\.0\.19041\.0"/u);
  assert.deepEqual(xml.match(/<Application\s[^>]+>/gu), [
    '<Application Id="HubProbe" Executable="HubProbe.exe"\n' +
    '                 uap10:RuntimeBehavior="packagedClassicApp" uap10:TrustLevel="mediumIL">',
  ]);
  assert.deepEqual(xml.match(/<rescap:Capability Name="[^"]+"/gu), [
    '<rescap:Capability Name="runFullTrust"',
  ]);
  assert.doesNotMatch(xml, /<Extensions\b|@PUBLISHER@/u);
  for (const [name, size] of [
    ['StoreLogo.png', 50], ['Square44x44Logo.png', 44], ['Square150x150Logo.png', 150],
  ]) {
    const png = layout.get(name);
    assert.ok(xml.includes(name));
    assert.equal(png.subarray(0, 8).toString('hex'), '89504e470d0a1a0a');
    assert.equal(png.readUInt32BE(16), size);
    assert.equal(png.readUInt32BE(20), size);
    const chunks = [];
    for (let offset = 8; offset + 12 <= png.length;) {
      const length = png.readUInt32BE(offset);
      if (png.toString('ascii', offset + 4, offset + 8) === 'IDAT') {
        chunks.push(png.subarray(offset + 8, offset + 8 + length));
      }
      offset += length + 12;
    }
    assert.equal(inflateSync(Buffer.concat(chunks)).length, size * (size * 4 + 1));
  }
});

test('mock signer accepts only the matching fixture publisher and pinned bytes', () => {
  assert.equal(mockSigner(fixture()), 'fixture-attested');
  assert.throws(() => mockSigner(fixture({ publisher: 'CN=Another Publisher' })));
  const tampered = fixture();
  tampered.get('HubProbe.exe')[127] ^= 1;
  assert.throws(() => mockSigner(tampered));
});

test('missing identity, malformed pins, changed bytes, and swapped roles fail closed', () => {
  assert.throws(() => fixture({ publisher: '' }), /PUBLISHER_REQUIRED/u);
  assert.throws(() => fixture({ publisher: 'CN=Probe\nInjected' }), /PUBLISHER_REQUIRED/u);
  assert.throws(() => fixture({ hubSha256: '' }), /SHA256_PIN_REQUIRED: HubProbe/u);
  assert.throws(() => fixture({ runner: fixtureProbe(3) }), /SHA256_MISMATCH: RunnerProbe/u);
  assert.throws(() => fixture({ hub: fixtureProbe(2), runner: fixtureProbe(1) }),
    /SHA256_MISMATCH: HubProbe/u);
  assert.throws(() => fixture({ runner: fixtureProbe(1), runnerSha256: hubSha256 }),
    /DISTINCT_PROBES_REQUIRED/u);
  const x86 = fixtureProbe(1);
  x86.writeUInt16LE(0x14c, 68);
  assert.throws(() => fixture({ hub: x86, hubSha256: createHash('sha256').update(x86).digest('hex') }),
    /X64_PE_REQUIRED: HubProbe/u);
});

test('CLI fails before reading payload paths when the Windows SDK is unavailable', () => {
  const env = Object.fromEntries(Object.entries(process.env)
    .filter(([name]) => name.toLowerCase() !== 'programfiles(x86)'));
  const script = fileURLToPath(new URL('build.mjs', import.meta.url));
  const result = spawnSync(process.execPath, [script, '--publisher', publisher], {
    env, encoding: 'utf8',
  });
  assert.ifError(result.error);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /^WINDOWS_SDK_REQUIRED:/u);
  assert.equal(result.stdout, '');
});
