import assert from 'node:assert/strict';
import test from 'node:test';
import { parseProviderLaunchRecord as parse } from '../apps/local-hub/provider-launch-record.mjs';
import { maxOwnerBindingBytes } from '../apps/local-runner/provider-owner-binding.mjs';

const binding = { runnerId: 'runner-fixture', endpointId: 'endpoint:fixture', profileId: 'profile-fixture' };
const expected = {
  binding,
  expectedOwnerSid: 'S-1-5-21-10-20-30-1000',
  fingerprint: Array(32).fill('AB').join(':'),
  queuePath: String.raw`C:\Fixture\queue.sqlite`,
};
const record = {
  schemaVersion: 1, ...binding, ownerSid: expected.expectedOwnerSid,
  certificateFingerprint: expected.fingerprint, queuePath: expected.queuePath,
  queueId: '12345678-1234-4234-8234-123456789abc', grantOwnerId: 'owner:fixture',
};
const source = JSON.stringify(record);
const encode = value => Buffer.from(JSON.stringify(value));

test('launch record v1 yields only frozen binding data, including at the reader byte limit', () => {
  const parsed = parse(Buffer.from(source.padEnd(maxOwnerBindingBytes)), expected);
  assert.deepEqual(parsed, record);
  assert.ok(Object.isFrozen(parsed));
});

test('launch record requires every independently supplied pin on the same record', () => {
  for (const [field, value] of Object.entries({
    runnerId: 'other', endpointId: 'other', profileId: 'other', ownerSid: 'S-1-5-18',
    certificateFingerprint: Array(32).fill('CD').join(':'), queuePath: String.raw`C:\Fixture\other.sqlite`,
  })) assert.equal(parse(encode({ ...record, [field]: value }), expected), null, field);
  assert.equal(parse(encode(record)), null);
  assert.equal(parse(encode({ ...record, ownerSid: null }), { ...expected, expectedOwnerSid: null }), null);
});

test('launch record rejects unsupported formats, duplicate fields, and authority or execution fields', () => {
  const { grantOwnerId, ...incomplete } = record;
  for (const value of [
    incomplete, { ...record, schemaVersion: 2 }, { ...record, queueId: 'unbound' },
    { ...record, grantOwnerId: '../outside' },
    ...Object.entries({ packageFamilyName: 'Xpotato.HubRunner.Runtime_fixture', ownerVerified: true,
      permissions: ['provider-account-consent'], args: ['watch'], token: 'fixture' })
      .map(([key, value]) => ({ ...record, [key]: value })),
  ]) assert.equal(parse(encode(value), expected), null, JSON.stringify(value));
  for (const bytes of [
    Buffer.from(source.replace('{', String.raw`{"\u0072unnerId":"earlier",`)),
    Buffer.from('\ufeff' + source), Buffer.from(source.padEnd(maxOwnerBindingBytes + 1)),
    Buffer.concat([encode(record), Buffer.from([0xff])]),
  ]) assert.equal(parse(bytes, expected), null);
});

test('a matching queue path still has to satisfy the existing Windows path grammar', () => {
  for (const queuePath of [String.raw`\\host\share\queue.sqlite`, String.raw`C:\Fixture\..\queue.sqlite`,
    String.raw`C:\Fixture\queue.sqlite:stream`, String.raw`C:\Fixture \queue.sqlite`]) {
    assert.equal(parse(encode({ ...record, queuePath }), { ...expected, queuePath }), null, queuePath);
  }
});
