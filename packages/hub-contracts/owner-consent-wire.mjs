import { Buffer } from 'node:buffer';

export const OWNER_CONSENT_NONCE_BYTES = 32;
export const OWNER_CONSENT_WIRE_VERSION = 0x01;

export const OWNER_CONSENT_WIRE_KIND = Object.freeze({
  challenge: 0x01,
  receipt: 0x02,
});
export const OWNER_CONSENT_WIRE_DECISION = Object.freeze({
  refused: 0x00,
  accepted: 0x01,
});

const VERSION_OFFSET = 0;
const KIND_OFFSET = VERSION_OFFSET + 1;
const NONCE_OFFSET = KIND_OFFSET + 1;
const DECISION_OFFSET = NONCE_OFFSET + OWNER_CONSENT_NONCE_BYTES;
const NONCE_TEXT_LENGTH = Math.ceil(OWNER_CONSENT_NONCE_BYTES * 8 / 6);

export const OWNER_CONSENT_CHALLENGE_FRAME_BYTES = DECISION_OFFSET;
export const OWNER_CONSENT_RECEIPT_FRAME_BYTES = DECISION_OFFSET + 1;

/** @param {string} nonce */
function nonceBytes(nonce) {
  if (typeof nonce !== 'string' || nonce.length !== NONCE_TEXT_LENGTH) {
    throw new TypeError('Owner consent nonce must be canonical Base64url');
  }
  const bytes = Buffer.from(nonce, 'base64url');
  if (bytes.length !== OWNER_CONSENT_NONCE_BYTES || bytes.toString('base64url') !== nonce) {
    throw new TypeError('Owner consent nonce must be canonical Base64url');
  }
  return bytes;
}

/**
 * @param {string} nonce
 * @param {number} kind
 * @param {number} length
 */
function encodeFrame(nonce, kind, length) {
  const bytes = nonceBytes(nonce);
  const frame = Buffer.alloc(length);
  frame[VERSION_OFFSET] = OWNER_CONSENT_WIRE_VERSION;
  frame[KIND_OFFSET] = kind;
  frame.set(bytes, NONCE_OFFSET);
  return frame;
}

/**
 * @param {Uint8Array} frame
 * @param {number} kind
 * @param {number} length
 */
function decodeFrame(frame, kind, length) {
  if (!(frame instanceof Uint8Array) || frame.length !== length ||
      frame[VERSION_OFFSET] !== OWNER_CONSENT_WIRE_VERSION || frame[KIND_OFFSET] !== kind) {
    throw new TypeError('Invalid owner consent frame');
  }
  return Buffer.from(frame.subarray(NONCE_OFFSET, DECISION_OFFSET)).toString('base64url');
}

/** @param {string} nonce */
export function encodeOwnerConsentChallenge(nonce) {
  return encodeFrame(nonce, OWNER_CONSENT_WIRE_KIND.challenge, OWNER_CONSENT_CHALLENGE_FRAME_BYTES);
}

/** @param {Uint8Array} frame */
export function decodeOwnerConsentChallenge(frame) {
  return { nonce: decodeFrame(frame, OWNER_CONSENT_WIRE_KIND.challenge, OWNER_CONSENT_CHALLENGE_FRAME_BYTES) };
}

/**
 * @param {string} nonce
 * @param {boolean} accepted
 */
export function encodeOwnerConsentReceipt(nonce, accepted) {
  if (typeof accepted !== 'boolean') {
    throw new TypeError('Owner consent decision must be a boolean');
  }
  const frame = encodeFrame(nonce, OWNER_CONSENT_WIRE_KIND.receipt, OWNER_CONSENT_RECEIPT_FRAME_BYTES);
  frame[DECISION_OFFSET] = accepted === true ? OWNER_CONSENT_WIRE_DECISION.accepted : OWNER_CONSENT_WIRE_DECISION.refused;
  return frame;
}

/** @param {Uint8Array} frame */
export function decodeOwnerConsentReceipt(frame) {
  const nonce = decodeFrame(frame, OWNER_CONSENT_WIRE_KIND.receipt, OWNER_CONSENT_RECEIPT_FRAME_BYTES);
  const decision = frame[DECISION_OFFSET];
  if (decision !== OWNER_CONSENT_WIRE_DECISION.accepted && decision !== OWNER_CONSENT_WIRE_DECISION.refused) {
    throw new TypeError('Invalid owner consent decision byte');
  }
  return { nonce, accepted: decision === OWNER_CONSENT_WIRE_DECISION.accepted };
}
