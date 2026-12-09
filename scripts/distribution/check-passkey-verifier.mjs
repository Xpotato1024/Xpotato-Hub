import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import { isAbsolute, join } from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';

const [directory, ...extra] = process.argv.slice(2);
if (!isAbsolute(directory ?? '') || extra.length) throw new Error('Provide the absolute bundle directory.');

const rpID = 'hub.example.test';
const origin = `https://${rpID}`;
const id = Buffer.from('hub-fixture-credential').toString('base64url');

function makeAssertion(challenge) {
  const { publicKey, privateKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const { x, y } = publicKey.export({ format: 'jwk' });
  // COSE EC2 key for ES256, with a 32-byte x and y coordinate.
  const coseKey = Buffer.concat([
    Buffer.from('a5010203262001215820', 'hex'), Buffer.from(x, 'base64url'),
    Buffer.from('225820', 'hex'), Buffer.from(y, 'base64url'),
  ]);
  const clientData = Buffer.from(JSON.stringify({ type: 'webauthn.get', challenge, origin }));
  // RP ID hash, UP and UV flags, and a sign count of one.
  const authenticatorData = Buffer.concat([
    createHash('sha256').update(rpID).digest(), Buffer.from([0x05, 0, 0, 0, 1]),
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

    const assertion = {
      ...makeAssertion(authentication.challenge),
      expectedChallenge: authentication.challenge,
      expectedOrigin: origin,
      expectedRPID: rpID,
      requireUserVerification: true,
    };
    const result = await verifier.verifyAuthenticationResponse(assertion);
    assert.equal(result.verified, true);
    assert.equal(result.authenticationInfo.newCounter, 1);
    await assert.rejects(() => verifier.verifyAuthenticationResponse({
      ...assertion, expectedChallenge: registration.challenge,
    }), /challenge/iu);
  });
}
