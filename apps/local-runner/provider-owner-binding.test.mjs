import assert from 'node:assert/strict';
import test from 'node:test';
import { maxOwnerBindingBytes, parseProviderOwnerBinding as parse } from './provider-owner-binding.mjs';
import { readWindowsProviderOwnerBinding as read } from './provider-owner-binding-windows.mjs';
import { inspectProviderOwnerBindingPolicyFixture } from './provider-grant-directory-policy.mjs';
import { assembleWindowsProviderRegistration as assemble } from './provider-windows-registration.mjs';

const target = { runnerId: 'runner-fixture', endpointId: 'endpoint:fixture', profileId: 'profile-fixture' };
const binding = { schemaVersion: 1, ...target };
const body = JSON.stringify(binding);
const applicationRoot = "C:\\Fixture\\[Hub]'日本";
const expectedOwnerSid = 'S-1-5-21-10-20-30-1000';
const systemSid = 'S-1-5-18';
const options = { applicationRoot, expectedOwnerSid, enrolledTargets: [target] };
const fixedPath = applicationRoot + '\\provider-owner-binding.json';
const paths = ['C:\\', 'C:\\Fixture', applicationRoot, fixedPath];

test('owner binding v1 returns only an immutable selection tuple', () => {
  const parsed = parse(Buffer.from(body));
  assert.deepEqual(parsed, binding);
  assert.ok(Object.isFrozen(parsed));
  assert.deepEqual(parse(Buffer.from(body.replace('"runnerId"', String.raw`"\u0072unnerId"`))), binding);
});

test('owner binding rejects missing, malformed, ambiguous and executable-bearing configuration', () => {
  for (const value of [
    '', 'null', '[]', '{', '{}', body + ' {}', '\ufeff' + body,
    body.replace('"schemaVersion":1', '"schemaVersion":2'),
    body.replace('"runner-fixture"', '"./runner.exe"'),
    body.replace('"profile-fixture"', '"profile-fixture\\n"'),
    body.replace('"endpoint:fixture"', '"../other"'),
    body.replace('"endpoint:fixture"', '[]'),
    body.replace('"profile-fixture"', '"D:\\\\outside"'),
    body.replace('"runnerId":', String.raw`"runnerId":"other","\u0072unnerId":`),
    body.replace('"schemaVersion":', '"schemaVersion":1,"schemaVersion":'),
    ...Object.entries({
      executable: 'C:\\outside.exe', command: 'launch.exe', args: ['--run'], env: { PATH: 'other' },
      enabled: true, grants: ['provider-setup'], ownerSid: expectedOwnerSid, userDataDirectory: applicationRoot,
      '__proto__': null,
    }).map(([field, value]) => JSON.stringify({ ...binding, [field]: value })),
    body.replace('{', '{"__proto__":null,'),
    body.padEnd(maxOwnerBindingBytes + 1),
  ]) {
    assert.equal(parse(Buffer.from(value)), null, JSON.stringify(value.slice(0, 120)));
  }
  assert.equal(parse(Buffer.concat([Buffer.from(body), Buffer.from([0xff])])), null);
  assert.equal(parse(undefined), null);
});

function fixture(payload = body) {
  return { fixedLocalVolume: true, entries: paths.map((path, index) => {
    const leaf = index === paths.length - 1;
    const protectedEntry = index >= paths.length - 2;
    const ownerSid = protectedEntry ? expectedOwnerSid : systemSid;
    return {
      path, kind: leaf ? 'file' : 'directory', ownerSid,
      reparsePoint: false, daclProtected: protectedEntry, daclCanonical: true,
      aces: [{ type: 'allow', sid: ownerSid, mask: 0x001f01ff, flags: 0 }],
      ...(leaf && { payload: Buffer.from(payload).toString('base64') }),
    };
  }) };
}

test('owner binding policy inspection reports the rejected entry role and first reason', () => {
  const policy = {
    protectedDirectory: applicationRoot,
    expectedOwnerSid,
    trustedSids: ['S-1-5-18', 'S-1-5-32-544'],
  };
  const { fixedLocalVolume, entries } = fixture();
  delete entries.at(-1).payload;
  const snapshot = { fixedLocalVolume, entries };
  assert.deepEqual(inspectProviderOwnerBindingPolicyFixture(policy, snapshot),
    { verified: true, rejectedEntry: undefined, rejectedReason: undefined });

  const volumeRoot = entries[0];
  const originalOwnerSid = volumeRoot.ownerSid;
  volumeRoot.ownerSid = 'S-1-1-0';
  volumeRoot.aces.push({ type: 'allow', sid: 'S-1-1-0', mask: 2, flags: 0 });
  assert.deepEqual(inspectProviderOwnerBindingPolicyFixture(policy, snapshot),
    { verified: false, rejectedEntry: 'volume-root', rejectedReason: 'owner' });
  volumeRoot.ownerSid = originalOwnerSid;
  assert.deepEqual(inspectProviderOwnerBindingPolicyFixture(policy, snapshot),
    { verified: false, rejectedEntry: 'volume-root', rejectedReason: 'ace' });
  volumeRoot.aces.pop();
  entries.at(-1).reparsePoint = true;
  assert.deepEqual(inspectProviderOwnerBindingPolicyFixture(policy, snapshot),
    { verified: false, rejectedEntry: 'selector', rejectedReason: 'reparse' });
});

function observed(result) {
  return { run: async () => Buffer.from(JSON.stringify(result)) };
}

test('Windows binding supplies only the pinned path chain and owner SID to the fixed reader', async () => {
  let called = false;
  const result = await read(options, {
    run: async (executable, args, input) => {
      called = true;
      assert.equal(executable, 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe');
      assert.deepEqual(args.slice(0, -1), ['-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand']);
      assert.ok(executable.length + args.join(' ').length + 4 < 32_767);
      assert.deepEqual(Buffer.from(input.trim(), 'base64').toString('utf8').split('\n'), [expectedOwnerSid, ...paths]);
      const script = Buffer.from(args.at(-1), 'base64').toString('utf16le');
      assert.ok(script.startsWith('$readBinding = $true\n'));
      assert.ok(!script.includes(applicationRoot));
      return Buffer.from(JSON.stringify(fixture()));
    },
  });
  assert.ok(called);
  assert.deepEqual(result, binding);
});

test('Windows binding fails closed on missing, invalid or unsafe same-handle evidence', async () => {
  assert.equal(await read(options, { run: async () => { throw new Error('fixture missing'); } }), null);
  assert.equal(await read(options, observed(fixture(''))), null);
  assert.equal(await read(options, observed(fixture('{}'))), null);
  assert.equal(await read(options, observed(fixture(body.padEnd(maxOwnerBindingBytes + 1)))), null);
  for (const change of [
    entries => { entries[3].path = 'C:\\Outside\\provider-owner-binding.json'; },
    entries => { entries[3].ownerSid = systemSid; },
    entries => { entries[2].ownerSid = systemSid; },
    entries => { entries[1].reparsePoint = true; },
    entries => { entries[3].reparsePoint = true; },
    entries => { entries[3].daclProtected = false; },
    entries => { entries[0].aces.push({ type: 'allow', sid: 'S-1-1-0', mask: 2, flags: 0 }); },
    entries => { delete entries[3].payload; },
    entries => { entries[3].payload += ' '; },
  ]) {
    const result = fixture();
    change(result.entries);
    assert.equal(await read(options, observed(result)), null, change.toString());
  }
});

test('Windows binding requires a canonical local application root and an enrolled tuple', async () => {
  let called = false;
  const runner = { run: async () => { called = true; } };
  for (const root of [undefined, 'relative', 'C:\\', '\\\\remote\\share', applicationRoot + '\\..',
    applicationRoot + ':stream', applicationRoot + '\\NUL']) {
    assert.equal(await read({ ...options, applicationRoot: root }, runner), null);
  }
  assert.equal(await read({ ...options, expectedOwnerSid: 'fixture' }, runner), null);
  assert.equal(await read({ ...options, enrolledTargets: [] }, runner), null);
  assert.equal(called, false);
  for (const field of Object.keys(target)) {
    assert.equal(await read({ ...options, enrolledTargets: [{ ...target, [field]: 'other' }] },
      observed(fixture())), null);
  }
});

test('Windows startup join requires the owner binding and the same live registration on every read', async () => {
  const certificate = 'fixture public certificate';
  const certificateFingerprint = 'AB:'.repeat(31) + 'AB';
  const enrolledTarget = { ...target, certificateFingerprint };
  const dbPath = applicationRoot + '\\queue.sqlite';
  const input = { applicationRoot, expectedOwnerSid, enrolledTarget, dbPath, certificate };
  const key = { runner: target.runnerId, fingerprint: certificateFingerprint };
  const active = { ...key, state: 'active' };
  const expiresAt = 200;
  let now = 100;
  let snapshot = fixture();
  let registration = active;
  let reads = 0;
  const readers = {
    windowsOptions: { run: async () => Buffer.from(JSON.stringify(snapshot)) },
    registrationReader(launch) {
      assert.deepEqual(launch, { dbPath, ...key, certificate });
      return request => {
        reads++;
        assert.deepEqual(request, key);
        return now < expiresAt ? registration : null;
      };
    },
  };

  assert.equal(await assemble({ ...input, expectedOwnerSid: undefined }, readers), null);
  assert.equal(await assemble({ ...input, enrolledTarget: undefined }, readers), null);
  assert.equal(reads, 0);
  for (const unavailable of [null, { ...active, state: 'pending' }]) {
    registration = unavailable;
    assert.equal(await assemble(input, readers), null);
  }
  registration = active;
  const { readRegisteredTarget } = await assemble(input, readers);
  const selected = await readRegisteredTarget();
  assert.deepEqual(selected, enrolledTarget);
  assert.ok(Object.isFrozen(selected));

  for (const nextBinding of [null, ...Object.keys(target).map(field =>
    fixture(JSON.stringify({ ...binding, [field]: 'replacement' })))]) {
    snapshot = nextBinding;
    const before = reads;
    assert.equal(await readRegisteredTarget(), null);
    assert.equal(reads, before);
  }
  snapshot = fixture();
  for (const next of [null, { ...active, state: 'revoked' }, { ...active, runner: 'replacement' },
    { ...active, fingerprint: 'CD:'.repeat(31) + 'CD' }]) {
    registration = next;
    assert.equal(await readRegisteredTarget(), null);
  }
  registration = active;
  now = expiresAt;
  assert.equal(await readRegisteredTarget(), null);
  assert.equal(await assemble(input, readers), null);
});
