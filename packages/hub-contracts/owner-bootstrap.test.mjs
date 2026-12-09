import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  isOwnerBootstrapChallengeCurrent,
  isOwnerBootstrapExchangeRequest,
  isOwnerBootstrapExchangeResult,
  isOwnerBootstrapFinishRequest,
  isOwnerBootstrapFinishResult,
} from './owner-bootstrap.mjs';

const challengeId = 'A'.repeat(43);
const expiresAt = 1_800_000_000_000;
const publicKey = {
  challenge: 'YQ',
  rp: { id: 'hub.example', name: 'Hub' },
  user: { id: 'Yg', name: 'owner', displayName: 'Owner' },
  pubKeyCredParams: [{ type: 'public-key', alg: -7 }],
  timeout: 50,
};
const result = { challengeId, expiresAt, publicKey };

test('first-owner messages use distinct envelopes and base64url identifiers', () => {
  assert.equal(isOwnerBootstrapExchangeRequest({ secret: challengeId }), true);
  assert.equal(isOwnerBootstrapExchangeRequest({ secret: challengeId + '\n' }), false);
  assert.equal(isOwnerBootstrapExchangeRequest({ secret: challengeId, challengeId }), false);
  assert.equal(isOwnerBootstrapExchangeResult(result), true);
  assert.equal(isOwnerBootstrapExchangeResult({ ...result, challengeId: 'short' }), false);
  assert.equal(isOwnerBootstrapFinishRequest({ challengeId, response: { id: 'Yw' } }), true);
  assert.equal(isOwnerBootstrapFinishRequest({ challengeId, response: { id: 'Yw=' } }), false);
  assert.equal(isOwnerBootstrapFinishRequest({ challengeId, response: [] }), false);
  assert.equal(isOwnerBootstrapFinishRequest({ challengeId, response: null }), false);
  assert.equal(isOwnerBootstrapFinishResult({ credentialId: 'Yw' }), true);
  assert.equal(isOwnerBootstrapFinishResult({ credentialId: '' }), false);
});

test('exchange result validates the options the browser needs to decode', () => {
  for (const options of [
    null,
    { ...publicKey, challenge: 'YQ==' },
    { ...publicKey, challenge: 'A' },
    { ...publicKey, rp: { name: 'Hub' } },
    { ...publicKey, user: { ...publicKey.user, id: 1 } },
    { ...publicKey, pubKeyCredParams: [] },
    { ...publicKey, pubKeyCredParams: [{ type: 'public-key', alg: '-7' }] },
    { ...publicKey, timeout: '50' },
  ]) {
    assert.equal(isOwnerBootstrapExchangeResult({ ...result, publicKey: options }), false);
  }
});

test('expiry uses safe epoch milliseconds and a strict upper bound', () => {
  for (const invalid of [
    String(expiresAt), '2027-01-15T08:00:00.000Z', -1, 1.5, Infinity,
    NaN, Number.MAX_SAFE_INTEGER + 1, null, undefined,
  ]) {
    assert.equal(isOwnerBootstrapExchangeResult({ ...result, expiresAt: invalid }), false);
    assert.equal(isOwnerBootstrapChallengeCurrent(invalid, expiresAt - 1), false);
  }
  assert.equal(isOwnerBootstrapExchangeResult({ ...result, expiresAt: 0 }), true);
  assert.equal(isOwnerBootstrapExchangeResult({ ...result, expiresAt: Number.MAX_SAFE_INTEGER }), true);
  assert.equal(isOwnerBootstrapChallengeCurrent(expiresAt, expiresAt - 1), true);
  assert.equal(isOwnerBootstrapChallengeCurrent(expiresAt, expiresAt), false);
  assert.equal(isOwnerBootstrapChallengeCurrent(expiresAt, expiresAt + 1), false);
  assert.equal(isOwnerBootstrapChallengeCurrent(expiresAt, String(expiresAt - 1)), false);
  assert.equal(isOwnerBootstrapChallengeCurrent(expiresAt / 1000, expiresAt - 1), false);
});
