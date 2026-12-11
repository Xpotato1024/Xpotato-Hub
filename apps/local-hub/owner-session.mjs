import { createHash, randomBytes } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { types } from 'node:util';
import { verifyAuthenticationResponse as verifyPasskey } from './passkey-verifier-source.mjs';

const challengeTTL = 120_000;
const sessionTTL = 600_000;
const setupStates = new Set(['adapter-unavailable','independent-pin-absent','configured']);

const isBase64url = value => typeof value === 'string' && /^[A-Za-z0-9_-]+$/u.test(value);
const isCounter = value => Number.isInteger(value) && value >= 0 && value <= 0xffffffff;
const isWallTime = value => Number.isSafeInteger(value) && value >= 0 && value <= Number.MAX_SAFE_INTEGER - sessionTTL;
const isElapsedTime = value => Number.isFinite(value) && value >= 0 && value <= Number.MAX_SAFE_INTEGER - sessionTTL;
const token = () => randomBytes(32).toString('base64url');
const digestToken = value => createHash('sha256').update(value).digest('hex');

function fields(input, required, optional = []) {
  if (input === null || typeof input !== 'object') return;
  const prototype = Object.getPrototypeOf(input);
  if (prototype !== Object.prototype && prototype !== null) return;
  const descriptors = Object.getOwnPropertyDescriptors(input);
  const keys = Reflect.ownKeys(descriptors);
  if (!required.every(key => Object.hasOwn(descriptors, key)) ||
      !keys.every(key => (required.includes(key) || optional.includes(key)) && Object.hasOwn(descriptors[key], 'value'))) return;
  return Object.fromEntries(keys.map(key => [key, descriptors[key].value]));
}

function authenticationResponse(input, id) {
  const response = fields(input, ['id', 'rawId', 'type', 'response', 'clientExtensionResults'],
    ['authenticatorAttachment']);
  if (!response || response.id !== id || response.rawId !== id || response.type !== 'public-key' ||
      (response.authenticatorAttachment !== undefined && !['platform', 'cross-platform'].includes(response.authenticatorAttachment))) return;
  const data = fields(response.response, ['clientDataJSON', 'authenticatorData', 'signature'],
    ['userHandle']);
  if (!data || ![data.clientDataJSON, data.authenticatorData, data.signature].every(isBase64url) ||
      (data.userHandle !== undefined && !isBase64url(data.userHandle)) || !fields(response.clientExtensionResults, [])) return;
  return { ...response, response: data, clientExtensionResults: {} };
}

// Internal configuration parser shared by static sessions and pinned holders.
export function parseOwnerSessionConfiguration(input, pinned = false) {
  const required = ['issuer', 'origin', 'rpID', 'verifyIngress', 'readOwnerCredential', 'updateOwnerCounter'];
  if (!pinned) required.push('credentialId');
  const config = fields(input, required, ['monotonicClock', 'wallClock', 'readVerifiedSetupConfiguration']);
  const { issuer, origin, rpID, credentialId, verifyIngress, readOwnerCredential, updateOwnerCounter } = config ?? {};
  const { monotonicClock = () => performance.now(), wallClock = Date.now, readVerifiedSetupConfiguration } = config ?? {};
  const url = typeof origin === 'string' ? URL.parse(origin) : null;
  if (url?.protocol !== 'https:' || url.origin !== origin ||
      typeof rpID !== 'string' || !/^[a-z0-9-]+(?:\.[a-z0-9-]+)*$/u.test(rpID) ||
      (url.hostname !== rpID && !url.hostname.endsWith('.' + rpID)) ||
      typeof issuer !== 'string' || !issuer.trim() || issuer.includes('\0') || (!pinned && !isBase64url(credentialId)) ||
      ![verifyIngress, readOwnerCredential, updateOwnerCounter, monotonicClock, wallClock]
        .every(callback => typeof callback === 'function') || types.isAsyncFunction(updateOwnerCounter) ||
      (readVerifiedSetupConfiguration !== undefined &&
        (typeof readVerifiedSetupConfiguration !== 'function' || types.isAsyncFunction(readVerifiedSetupConfiguration)))) {
    throw new TypeError('Invalid owner session configuration');
  }
  return { ...config, monotonicClock, wallClock };
}

// verifyIngress returns the verified HTTPS origin and a stable private browser object.
// updateOwnerCounter synchronously checks the exact active scope, version and old
// counter, and returns true only after committing. Re-enrollment must change version.
export function createOwnerSession(input) {
  const { issuer, origin, rpID, credentialId, verifyIngress, readOwnerCredential, updateOwnerCounter,
    monotonicClock, wallClock, readVerifiedSetupConfiguration } = parseOwnerSessionConfiguration(input);
  const scope = Object.freeze({ issuer, origin, rpID, credentialId });
  let pending;
  let active;
  let verifying = false;
  let stopped = false;

  function browserFor(context) {
    const ingress = fields(verifyIngress(context), ['origin', 'browser']);
    if (ingress?.origin === origin && ingress.browser && typeof ingress.browser === 'object') return ingress.browser;
  }

  function begin(context) {
    try {
      if (stopped || verifying) return;
      const browser = browserFor(context);
      const now = monotonicClock();
      if (!browser || !isElapsedTime(now) || stopped || verifying) return;
      const challenge = token();
      const browserBinding = token();
      pending = { browser, browserBinding, challenge, deadline: now + challengeTTL };
      return {
        browserBinding,
        options: {
          challenge, rpId: rpID, timeout: challengeTTL, userVerification: 'required',
          allowCredentials: [{ id: credentialId, type: 'public-key' }],
        },
      };
    } catch {
      return undefined;
    }
  }

  async function finish(context, input) {
    let attempt;
    try {
      if (stopped || verifying) return;
      const browser = browserFor(context);
      const assertion = fields(input, ['browserBinding', 'response']);
      const response = authenticationResponse(assertion?.response, credentialId);
      if (stopped || verifying || !browser || !response || pending?.browser !== browser ||
          pending.browserBinding !== assertion.browserBinding) return;
      attempt = pending;
      verifying = true;
      const now = monotonicClock();
      if (!isElapsedTime(now) || now >= attempt.deadline || pending !== attempt) return;
      const credential = readOwnerCredential(scope);
      const { id, version, publicKey, counter } = credential ?? {};
      if (id !== credentialId || typeof version !== 'string' || !version ||
          !(publicKey instanceof Uint8Array) || !publicKey.length || !isCounter(counter) || pending !== attempt) return;
      const result = await verifyPasskey({
        response, expectedChallenge: attempt.challenge, expectedOrigin: origin, expectedRPID: rpID,
        expectedType: 'webauthn.get', requireUserVerification: true,
        credential: { id, publicKey: new Uint8Array(publicKey), counter },
      });
      const info = result?.authenticationInfo;
      const newCounter = info?.newCounter;
      if (stopped || pending !== attempt || result?.verified !== true || info?.userVerified !== true ||
          info.credentialID !== id || info.origin !== origin || info.rpID !== rpID || !isCounter(newCounter) ||
          (newCounter <= counter && (counter !== 0 || newCounter !== 0))) return;
      const verifiedBrowser = browserFor(context);
      const verifiedAt = monotonicClock();
      if (stopped || pending !== attempt || verifiedBrowser !== browser ||
          !isElapsedTime(verifiedAt) || verifiedAt >= attempt.deadline) return;
      const committed = updateOwnerCounter({ scope, credentialVersion: version, counter, newCounter });
      if (types.isPromise(committed)) committed.catch(() => {});
      if (committed !== true || stopped || pending !== attempt) return;
      const wallIssuedAt = wallClock();
      const issuedAt = monotonicClock();
      if (stopped || pending !== attempt || !isElapsedTime(issuedAt) || issuedAt >= attempt.deadline ||
          !isWallTime(wallIssuedAt)) return;
      const sessionId = token();
      active = { browser, sessionDigest: digestToken(sessionId), version,
        deadline: issuedAt + sessionTTL, expiresAt: wallIssuedAt + sessionTTL };
      return sessionId;
    } catch {
      return undefined;
    } finally {
      if (attempt) {
        if (pending === attempt) pending = undefined;
        verifying = false;
      }
    }
  }

  function read(context, sessionId) {
    try {
      if (stopped || typeof sessionId !== 'string' || sessionId.length !== 43) return;
      const browser = browserFor(context);
      const session = active;
      if (!browser || session?.browser !== browser || session.sessionDigest !== digestToken(sessionId)) return;
      const credential = readOwnerCredential(scope);
      const now = monotonicClock();
      if (stopped || active !== session || !isElapsedTime(now)) return;
      if (now >= session.deadline || credential?.id !== credentialId || credential.version !== session.version) {
        active = undefined;
        return;
      }
      const summary = { scope: 'owner.self.read', expiresAt: session.expiresAt };
      // Only a trusted embedding host may provide this fresh, coarse value.
      // Never infer enrollment or write authority from owner.self.read.
      if (readVerifiedSetupConfiguration !== undefined) {
        let state = 'adapter-unavailable';
        try {
          const raw = readVerifiedSetupConfiguration();
          if (types.isPromise(raw)) Promise.prototype.then.call(raw, undefined, () => {});
          if (setupStates.has(raw)) state = raw;
        } catch { /* fixed unavailable, no process or credential details */ }
        const afterRead = monotonicClock();
        if (stopped || active !== session || !isElapsedTime(afterRead) || afterRead >= session.deadline) return;
        summary.ownerBootstrapSetup = Object.freeze({ state, canAuthorizeWrite: false });
      }
      return Object.freeze(summary);
    } catch {
      return undefined;
    }
  }

  function logout(context) {
    try {
      if (stopped) return;
      const browser = browserFor(context);
      if (!browser) return;
      if (pending?.browser === browser) pending = undefined;
      if (active?.browser === browser) active = undefined;
    } catch {
      return undefined;
    }
  }

  function stop() {
    stopped = true;
    pending = active = undefined;
  }

  return Object.freeze({ begin, finish, read, logout, stop });
}
