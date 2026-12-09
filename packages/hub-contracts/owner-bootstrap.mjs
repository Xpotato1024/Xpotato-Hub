/**
 * @param {unknown} value
 * @returns {value is Record<string, unknown>}
 */
function isRecord(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * @param {unknown} value
 * @param {string[]} keys
 * @returns {value is Record<string, unknown>}
 */
function hasFields(value, keys) {
  return isRecord(value) && Object.keys(value).length === keys.length &&
    keys.every(key => Object.hasOwn(value, key));
}

/** @param {unknown} value @returns {value is string} */
function isBase64url(value) {
  return typeof value === 'string' && value.length > 0 && !/[^A-Za-z0-9_-]/u.test(value);
}

/** @param {unknown} value @returns {value is string} */
function isEncodedBytes(value) {
  return isBase64url(value) && value.length % 4 !== 1;
}

/** @param {unknown} value @returns {value is string} */
function isToken(value) {
  return isBase64url(value) && value.length === 43;
}

/** @param {unknown} value @returns {value is string} */
function isNonemptyText(value) {
  return typeof value === 'string' && value.length > 0;
}

/** @param {unknown} value @returns {value is number} */
function isNonnegativeSafeInteger(value) {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

/**
 * @typedef {Record<string, unknown> & {
 *   challenge: string,
 *   rp: { id: string, name: string },
 *   user: { id: string, name: string, displayName: string },
 *   pubKeyCredParams: { type: 'public-key', alg: number }[],
 *   timeout?: number
 * }} OwnerBootstrapPublicKey
 */

/** @param {unknown} value @returns {value is OwnerBootstrapPublicKey} */
function isPublicKey(value) {
  return isRecord(value) && isEncodedBytes(value.challenge) &&
    isRecord(value.rp) && isNonemptyText(value.rp.id) && isNonemptyText(value.rp.name) &&
    isRecord(value.user) && isEncodedBytes(value.user.id) &&
    isNonemptyText(value.user.name) && isNonemptyText(value.user.displayName) &&
    Array.isArray(value.pubKeyCredParams) && value.pubKeyCredParams.length > 0 &&
    value.pubKeyCredParams.every(param =>
      isRecord(param) && param.type === 'public-key' && Number.isSafeInteger(param.alg)) &&
    (!Object.hasOwn(value, 'timeout') || isNonnegativeSafeInteger(value.timeout));
}

/** @typedef {{ secret: string }} OwnerBootstrapExchangeRequest */
/** @typedef {{ challengeId: string, expiresAt: number, publicKey: OwnerBootstrapPublicKey }} OwnerBootstrapExchangeResult */
/** @typedef {{ challengeId: string, response: Record<string, unknown> & { id: string } }} OwnerBootstrapFinishRequest */
/** @typedef {{ credentialId: string }} OwnerBootstrapFinishResult */

/** @param {unknown} value @returns {value is OwnerBootstrapExchangeRequest} */
export function isOwnerBootstrapExchangeRequest(value) {
  return hasFields(value, ['secret']) && isToken(value.secret);
}

/** @param {unknown} value @returns {value is OwnerBootstrapExchangeResult} */
export function isOwnerBootstrapExchangeResult(value) {
  return hasFields(value, ['challengeId', 'expiresAt', 'publicKey']) &&
    isToken(value.challengeId) && isNonnegativeSafeInteger(value.expiresAt) && isPublicKey(value.publicKey);
}

/** @param {unknown} value @returns {value is OwnerBootstrapFinishRequest} */
export function isOwnerBootstrapFinishRequest(value) {
  return hasFields(value, ['challengeId', 'response']) && isToken(value.challengeId) &&
    isRecord(value.response) && isBase64url(value.response.id);
}

/** @param {unknown} value @returns {value is OwnerBootstrapFinishResult} */
export function isOwnerBootstrapFinishResult(value) {
  return hasFields(value, ['credentialId']) && isBase64url(value.credentialId);
}

/**
 * @param {unknown} expiresAt
 * @param {unknown} now
 */
export function isOwnerBootstrapChallengeCurrent(expiresAt, now) {
  return isNonnegativeSafeInteger(expiresAt) && isNonnegativeSafeInteger(now) && now < expiresAt;
}
