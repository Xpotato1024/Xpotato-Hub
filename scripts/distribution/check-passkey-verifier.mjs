import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import { isAbsolute, join } from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';

const [directory, ...extra] = process.argv.slice(2);
const ownerAudit = extra.length === 1 && extra[0] === '--owner';
if (!isAbsolute(directory ?? '') || (extra.length && !ownerAudit)) {
  throw new Error('Provide the absolute bundle directory and optionally --owner.');
}

// Run the owner audit from the full checkout with the package-lock.json dependencies
// already installed and both bundles already generated from that checkout.
// PowerShell, with $generated set to the absolute build-passkey-verifier.mjs output root:
// node --no-global-search-paths scripts/distribution/check-passkey-verifier.mjs (Join-Path $generated 'passkey-verifier') --owner
// The full checkout supplies apps/local-hub/passkey-verifier-source.mjs,
// apps/local-hub/owner-webauthn.mjs and its relative imports, including
// apps/local-runner/protocol.mjs. The Windows staging helper also runs with --owner.

const rpID = 'hub.example.test';
const origin = `https://${rpID}`;
const id = Buffer.from('hub-fixture-credential').toString('base64url');

function makeAssertion(challenge, { publicKey, privateKey }, {
  clientOrigin = origin, authenticatorRPID = rpID, flags = 0x05,
} = {}) {
  const { x, y } = publicKey.export({ format: 'jwk' });
  // COSE EC2 key for ES256, with a 32-byte x and y coordinate.
  const coseKey = Buffer.concat([
    Buffer.from('a5010203262001215820', 'hex'), Buffer.from(x, 'base64url'),
    Buffer.from('225820', 'hex'), Buffer.from(y, 'base64url'),
  ]);
  const clientData = Buffer.from(JSON.stringify({ type: 'webauthn.get', challenge, origin: clientOrigin }));
  // RP ID hash, authenticator flags, and a sign count of one.
  const authenticatorData = Buffer.concat([
    createHash('sha256').update(authenticatorRPID).digest(), Buffer.from([flags, 0, 0, 0, 1]),
  ]);
  const signed = Buffer.concat([authenticatorData, createHash('sha256').update(clientData).digest()]);
  return {
    credential: { id, publicKey: coseKey, counter: 0 },
    response: {
      id, rawId: id, type: 'public-key', clientExtensionResults: {},
      response: {
        clientDataJSON: clientData.toString('base64url'),
        authenticatorData: authenticatorData.toString('base64url'),
        signature: sign('sha256', signed, privateKey).toString('base64url'),
      },
    },
  };
}

const variants = [
  ['source', () => import('../../apps/local-hub/passkey-verifier-source.mjs')],
  ['CommonJS', async () => (await import(pathToFileURL(join(directory, 'passkey-verifier.cjs')))).default],
  ['ESM', () => import(pathToFileURL(join(directory, 'passkey-verifier.mjs')))],
];
for (const [name, load] of variants) {
  test(name, async () => {
    const verifier = await load();
    const registration = await verifier.generateRegistrationOptions({
      rpID, rpName: 'Hub fixture', userName: 'fixture', userID: Buffer.from('fixture'),
      attestationType: 'none',
    });
    assert.equal(registration.rp.id, rpID);
    assert.equal(registration.user.id, Buffer.from('fixture').toString('base64url'));
    assert.ok(Buffer.from(registration.challenge, 'base64url').length >= 16);
    assert.equal(typeof verifier.verifyRegistrationResponse, 'function');

    const authentication = await verifier.generateAuthenticationOptions({
      rpID, allowCredentials: [{ id }], userVerification: 'required',
    });
    assert.equal(authentication.rpId, rpID);
    assert.equal(authentication.allowCredentials[0].id, id);
    assert.ok(Buffer.from(authentication.challenge, 'base64url').length >= 16);

    const keyPair = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
    const assertion = {
      ...makeAssertion(authentication.challenge, keyPair),
      expectedChallenge: authentication.challenge,
      expectedOrigin: origin,
      expectedRPID: rpID,
      requireUserVerification: true,
    };
    const result = await verifier.verifyAuthenticationResponse(assertion);
    assert.equal(result.verified, true);
    assert.equal(result.authenticationInfo.newCounter, 1);
    assert.equal(result.authenticationInfo.credentialID, id);
    assert.equal(result.authenticationInfo.userVerified, true);
    assert.equal(result.authenticationInfo.origin, origin);
    assert.equal(result.authenticationInfo.rpID, rpID);
    await assert.rejects(() => verifier.verifyAuthenticationResponse({
      ...assertion, expectedChallenge: registration.challenge,
    }), /challenge/iu);
    if (ownerAudit) {
      await checkOwner(verifier.verifyAuthenticationResponse, authentication.challenge, assertion, keyPair);
    }
  });
}

async function checkOwner(verifyAuthenticationResponse, value, { credential, response }, keyPair) {
  const { createOwnerWebAuthnVerifier } = await import('../../apps/local-hub/owner-webauthn.mjs');
  const now = 1_000;
  const expiresAt = now + 60_000;
  const challengeId = 'fixture-challenge';
  const binding = {
    issuer: 'fixture-issuer', action: 'approve', caseId: 'fixture-case',
    queueId: 'fixture-queue', runner: 'fixture-runner', fingerprint: 'AB:'.repeat(31) + 'AB',
  };
  const wrongBinding = { ...binding, fingerprint: 'CD:'.repeat(31) + 'CD' };
  const expectedScope = { ...binding, origin, rpID, challengeId, credentialId: id };
  const challenge = { ...binding, origin, rpID, id: challengeId, value, expiresAt };
  const version = 'fixture-version';
  let counter = credential.counter;
  let spent = false;
  let active = true;
  const attempts = [];
  const owner = createOwnerWebAuthnVerifier({
    origin, rpID, issuer: binding.issuer, ownerCredentialIds: [id],
    verifyAuthenticationResponse, clock: () => now,
    store: {
      read: scope => {
        // Return the stored binding even on a mismatch so the adapter must check it.
        if (spent || scope.challengeId !== challengeId || scope.credentialId !== id) return;
        return { challenge, credential: { ...credential, version, counter } };
      },
      consume: request => {
        attempts.push(request);
        assert.deepEqual(request, {
          scope: expectedScope, expectedChallenge: value, expiresAt,
          credentialVersion: version, counter, newCounter: 1,
        });
        if (!active || spent || now >= expiresAt) return false;
        spent = true;
        counter = request.newCounter;
        return true;
      },
    },
  });

  const request = { binding, challengeId, response };
  for (const [label, options] of [
    ['different HTTPS origin', { clientOrigin: `${origin}:8443` }],
    ['different RP ID hash', { authenticatorRPID: 'other.example.test' }],
    ['missing UV flag', { flags: 0x01 }],
  ]) {
    const signed = makeAssertion(value, keyPair, options);
    assert.equal(await owner.verify({ ...request, response: signed.response }), undefined, label);
  }
  assert.equal(await owner.verify({ ...request, binding: wrongBinding }), undefined);
  assert.equal(attempts.length, 0);

  // Simulate revocation between the enrollment snapshot and the atomic commit.
  active = false;
  assert.equal(await owner.verify(request), undefined);
  assert.equal(attempts.length, 1);
  assert.equal(spent, false);
  assert.equal(counter, 0);

  active = true;
  const proof = await owner.verify(request);
  assert.equal(typeof proof?.proofRef, 'string');
  assert.equal(attempts.length, 2);
  assert.equal(spent, true);
  assert.equal(counter, 1);
  assert.equal(owner.consumeProof(proof, wrongBinding, now), undefined);
  assert.equal(owner.consumeProof(proof, binding, now), expiresAt);
  assert.equal(owner.consumeProof(proof, binding, now), undefined);
  assert.equal(await owner.verify(request), undefined);
  assert.equal(attempts.length, 2);
}
