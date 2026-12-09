import assert from 'node:assert/strict';
import test from 'node:test';
import { createOwnerWebAuthnVerifier } from './owner-webauthn.mjs';

const origin = 'https://hub.example.test';
const rpID = 'example.test';
const binding = Object.freeze({
  issuer: 'owner-fixture', action: 'approve', caseId: 'case-1', queueId: 'queue-1',
  runner: 'runner-1', fingerprint: 'AB:'.repeat(31) + 'AB',
});
const challengeId = 'challenge-1';
const challenge = 'A'.repeat(43);
const credentialId = 'fixture-owner';
const response = { id: credentialId };
const expiresAt = 2000;
const validResult = {
  verified: true,
  authenticationInfo: { credentialID: credentialId, origin, rpID, userVerified: true, newCounter: 0 },
};

function fixture() {
  const state = {
    now: 1000,
    challenge: { ...binding, origin, rpID, id: challengeId, value: challenge, expiresAt },
    credential: { id: credentialId, version: 'v1', counter: 0, publicKey: Uint8Array.of(1, 2) },
    spent: false,
  };
  const calls = [];
  const config = {
    origin, rpID, issuer: binding.issuer, ownerCredentialIds: [credentialId],
    clock: () => state.now,
    async verifyAuthenticationResponse(options) {
      calls.push(options);
      return validResult;
    },
    store: {
      async read() {
        if (!state.spent) return { challenge: state.challenge, credential: state.credential };
      },
      async consume({ scope, expectedChallenge, expiresAt, credentialVersion, counter, newCounter }) {
        if (state.spent || state.now >= expiresAt || state.challenge.expiresAt !== expiresAt ||
            state.challenge.value !== expectedChallenge || state.challenge.id !== scope.challengeId ||
            state.credential?.id !== scope.credentialId || state.credential.version !== credentialVersion ||
            state.credential.counter !== counter) return false;
        for (const key of [...Object.keys(binding), 'origin', 'rpID']) {
          if (state.challenge[key] !== scope[key]) return false;
        }
        state.spent = true;
        state.credential.counter = newCounter;
        return true;
      },
    },
  };
  return { state, config, calls };
}

const input = { binding, challengeId, response };

test('owner verification passes trusted inputs to WebAuthn and hands off a redacted single-use proof', async () => {
  const { config, calls, state } = fixture();
  const verify = config.verifyAuthenticationResponse;
  config.verifyAuthenticationResponse = async options => {
    await verify(options);
    return { ...validResult, authenticationInfo: { ...validResult.authenticationInfo, newCounter: 1 } };
  };
  const adapter = createOwnerWebAuthnVerifier(config);
  const proof = await adapter.verify(input);
  assert.deepEqual(calls, [{
    response, expectedChallenge: challenge, expectedOrigin: origin, expectedRPID: rpID,
    expectedType: 'webauthn.get', requireUserVerification: true,
    credential: { id: credentialId, publicKey: Uint8Array.of(1, 2), counter: 0 },
  }]);
  assert.equal(state.credential.counter, 1);
  assert.deepEqual(Object.keys(proof), ['proofRef']);
  assert.equal(typeof proof.proofRef, 'string');
  assert.equal(adapter.consumeProof({ ...proof }, binding, 1000), undefined);
  assert.equal(createOwnerWebAuthnVerifier(config).consumeProof(proof, binding, 1000), undefined);
  assert.equal(adapter.consumeProof(proof, { ...binding, action: 'revoke' }, 1000), undefined);
  assert.equal(adapter.consumeProof(proof, binding, 1000), expiresAt);
  assert.equal(adapter.consumeProof(proof, binding, 1000), undefined);
  assert.equal(await adapter.verify(input), undefined);
});

test('owner verification rejects invalid configuration and unbound, expired or unknown requests', async () => {
  const { config, calls, state } = fixture();
  for (const override of [
    { origin: 'http://hub.example.test' }, { origin: origin + '/' }, { rpID: 'other.test' },
    { ownerCredentialIds: [] }, { store: { read() {} } }, { verifyAuthenticationResponse: null },
  ]) assert.throws(() => createOwnerWebAuthnVerifier({ ...config, ...override }), TypeError);
  const adapter = createOwnerWebAuthnVerifier(config);
  config.ownerCredentialIds.push('foreign');
  const unregistered = { id: 'foreign' };
  for (const [key, value] of Object.entries({
    issuer: 'another-owner', action: 'revoke', caseId: 'case-2', queueId: 'queue-2', runner: 'runner-2',
    fingerprint: 'CD:'.repeat(31) + 'CD',
  })) assert.equal(await adapter.verify({ ...input, binding: { ...binding, [key]: value } }), undefined);
  assert.equal(await adapter.verify({ ...input, challengeId: 'challenge-2' }), undefined);
  state.credential.id = 'foreign';
  assert.equal(await adapter.verify({ ...input, response: unregistered }), undefined);
  state.credential.id = credentialId;
  for (const [key, value] of [['origin', 'https://other.example.test'], ['rpID', 'hub.example.test']]) {
    const original = state.challenge[key];
    state.challenge[key] = value;
    assert.equal(await adapter.verify(input), undefined);
    state.challenge[key] = original;
  }
  state.now = expiresAt;
  assert.equal(await adapter.verify(input), undefined);
  assert.equal(calls.length, 0);
  assert.equal(state.spent, false);
});

test('owner verification denies rejected, malformed and mismatched verifier output', async () => {
  for (const result of [
    { ...validResult, verified: false }, { verified: true }, { ...validResult, verified: 'true' },
    ...[
      { userVerified: false }, { credentialID: 'other' }, { origin: 'https://other.example.test' },
      { rpID: 'other.test' }, { newCounter: -1 },
    ].map(override => ({ verified: true, authenticationInfo: { ...validResult.authenticationInfo, ...override } })),
  ]) {
    const { config, state } = fixture();
    config.verifyAuthenticationResponse = async () => result;
    assert.equal(await createOwnerWebAuthnVerifier(config).verify(input), undefined);
    assert.equal(state.spent, false);
  }
  const { config, state } = fixture();
  config.verifyAuthenticationResponse = async () => { throw new Error('fixture verifier details'); };
  assert.equal(await createOwnerWebAuthnVerifier(config).verify(input), undefined);
  assert.equal(state.spent, false);
});

test('only one concurrent assertion at counter zero can spend a challenge', async () => {
  const { config, state, calls } = fixture();
  const adapter = createOwnerWebAuthnVerifier(config);
  const proofs = (await Promise.all([adapter.verify(input), adapter.verify(input)])).filter(Boolean);
  assert.equal(calls.length, 2);
  assert.equal(proofs.length, 1);
  assert.equal(state.spent, true);
  assert.equal(adapter.consumeProof(proofs[0], binding, expiresAt), undefined);
});

test('store expiry, credential rotation, counter races and commit errors prevent proof issuance', async () => {
  for (const change of [
    state => { state.now = expiresAt; },
    state => { state.credential.version = 'v2'; },
    state => { state.credential.counter = 10; },
  ]) {
    const { config, state } = fixture();
    config.verifyAuthenticationResponse = async () => {
      change(state);
      return validResult;
    };
    assert.equal(await createOwnerWebAuthnVerifier(config).verify(input), undefined);
    assert.equal(state.spent, false);
  }
  const { config } = fixture();
  config.store.consume = async () => { throw new Error('fixture store error'); };
  assert.equal(await createOwnerWebAuthnVerifier(config).verify(input), undefined);
});
