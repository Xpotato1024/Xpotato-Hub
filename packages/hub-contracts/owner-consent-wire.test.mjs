import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import test from 'node:test';
import {
  OWNER_CONSENT_NONCE_BYTES,
  OWNER_CONSENT_CHALLENGE_FRAME_BYTES,
  OWNER_CONSENT_RECEIPT_FRAME_BYTES,
  encodeOwnerConsentChallenge,
  decodeOwnerConsentChallenge,
  encodeOwnerConsentReceipt,
  decodeOwnerConsentReceipt,
} from './owner-consent-wire.mjs';

const NONCE = 'AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8';
const CHALLENGE = Buffer.from('0101000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f', 'hex');
const ACCEPTED = Buffer.from('0102000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f01', 'hex');
const REFUSED = Buffer.from('0102000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f00', 'hex');

test('challenge and both receipts match the canonical bytes and round trip', () => {
  assert.equal(OWNER_CONSENT_NONCE_BYTES, 32);
  assert.equal(OWNER_CONSENT_CHALLENGE_FRAME_BYTES, 34);
  assert.equal(OWNER_CONSENT_RECEIPT_FRAME_BYTES, 35);
  assert.deepEqual(encodeOwnerConsentChallenge(NONCE), CHALLENGE);
  assert.deepEqual(decodeOwnerConsentChallenge(encodeOwnerConsentChallenge(NONCE)), { nonce: NONCE });

  assert.deepEqual(encodeOwnerConsentReceipt(NONCE, true), ACCEPTED);
  assert.deepEqual(encodeOwnerConsentReceipt(NONCE, false), REFUSED);
  assert.deepEqual(decodeOwnerConsentReceipt(encodeOwnerConsentReceipt(NONCE, true)), { nonce: NONCE, accepted: true });
  assert.deepEqual(decodeOwnerConsentReceipt(encodeOwnerConsentReceipt(NONCE, false)), { nonce: NONCE, accepted: false });
});

test('decoder accepts a complete Uint8Array view with a nonzero offset', () => {
  const carrier = Uint8Array.of(0xff, ...ACCEPTED, 0xff);
  assert.deepEqual(decodeOwnerConsentReceipt(carrier.subarray(1, -1)), { nonce: NONCE, accepted: true });
});

test('decoders reject invalid versions and kinds even at the expected length', () => {
  for (const [decode, frame, otherKind] of [
    [decodeOwnerConsentChallenge, CHALLENGE, 0x02],
    [decodeOwnerConsentReceipt, ACCEPTED, 0x01],
  ]) {
    for (const [offset, invalidBytes] of [[0, [0, 2, 255]], [1, [0, otherKind, 255]]]) {
      for (const byte of invalidBytes) {
        const malformed = Buffer.from(frame);
        malformed[offset] = byte;
        assert.throws(() => decode(malformed), TypeError);
      }
    }
  }
  assert.throws(() => decodeOwnerConsentReceipt(CHALLENGE), TypeError);
  assert.throws(() => decodeOwnerConsentChallenge(ACCEPTED), TypeError);
});

test('decoders reject truncated, extended, and non-byte-array inputs', () => {
  for (const [decode, frame] of [
    [decodeOwnerConsentChallenge, CHALLENGE],
    [decodeOwnerConsentReceipt, ACCEPTED],
  ]) {
    for (let length = 0; length < frame.length; length += 1) {
      assert.throws(() => decode(frame.subarray(0, length)), TypeError);
    }
    assert.throws(() => decode(Buffer.concat([frame, Buffer.from([0])])), TypeError);
    for (const input of [undefined, null, [...frame], frame.toString('hex'), new DataView(frame.buffer)]) {
      assert.throws(() => decode(input), TypeError);
    }
  }
});

test('encoders require the canonical unpadded Base64url nonce', () => {
  const invalidNonces = [
    undefined, null, Buffer.alloc(32),
    NONCE.slice(1), `${NONCE}A`, `${NONCE}=`,
    Buffer.alloc(31).toString('base64url'), Buffer.alloc(33).toString('base64url'),
    ` ${NONCE.slice(1)}`, `${NONCE.slice(0, -1)}\n`,
    `${NONCE.slice(0, -1)}9`, // Nonzero unused bits in the final character.
    Buffer.alloc(32, 255).toString('base64').slice(0, -1), // Standard Base64 alphabet.
  ];
  for (const nonce of invalidNonces) {
    assert.throws(() => encodeOwnerConsentChallenge(nonce), TypeError);
    assert.throws(() => encodeOwnerConsentReceipt(nonce, true), TypeError);
  }
});

test('receipts require an explicit boolean and reject every unknown decision byte', () => {
  for (const accepted of [undefined, null, 0, 1, 'accepted', 'false', {}]) {
    assert.throws(() => encodeOwnerConsentReceipt(NONCE, accepted), TypeError);
  }
  for (let decision = 2; decision <= 255; decision += 1) {
    const frame = Buffer.from(ACCEPTED);
    frame[frame.length - 1] = decision;
    assert.throws(() => decodeOwnerConsentReceipt(frame), TypeError);
  }
});
