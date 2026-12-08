import { PROVIDER_RELEASE_CATALOG } from './provider-release-catalog.mjs';

const releases = new Map(PROVIDER_RELEASE_CATALOG.map(release => [release.provider, release]));
const setup = 'provider-setup';
const account = 'provider-account-consent';
const states = new Map([
  [setup, new Set(['installed', 'missing'])],
  [account, new Set(['account-verified', 'auth-required', 'auth-rejected', 'unknown'])],
]);
const targetFields = ['runnerId', 'endpointId', 'profileId'];
const registeredTargetFields = [...targetFields, 'certificateFingerprint'];
const observationFields = ['id', 'scope', 'state', 'issuedAtMs', 'expiresAtMs'];
const observationId = /^[A-Za-z0-9_-]{1,100}$/u;
const maxRecentObservations = 256;
export const PROVIDER_OBSERVATION_MAX_AGE_MS = 5 * 60_000;

function matches(value, expected, fields) {
  return Boolean(value && fields.every(field => Object.hasOwn(value, field) && value[field] === expected[field]));
}

function exactFields(value, fields) {
  return value !== null && typeof value === 'object' && !Array.isArray(value) &&
    Reflect.ownKeys(value).length === fields.length && fields.every(field => Object.hasOwn(value, field));
}

function isCurrent({ issuedAtMs, expiresAtMs }, now) {
  return Number.isSafeInteger(now) && Number.isSafeInteger(issuedAtMs) && Number.isSafeInteger(expiresAtMs) &&
    0 <= issuedAtMs && issuedAtMs <= now && now < expiresAtMs &&
    expiresAtMs - issuedAtMs <= PROVIDER_OBSERVATION_MAX_AGE_MS;
}

// Internal, in-memory boundary for one registered Runner context. Only a trusted
// producer may record normalized observations from verification on that context.
// The context supplies the live registration, local execution identity and grants.
export function createProviderObservationStore({ readRegisteredIdentity, evaluateGrant }, { clock = Date.now } = {}) {
  const records = new Map();
  let boundIdentity;

  function currentIdentity() {
    const current = readRegisteredIdentity();
    if (!current || (boundIdentity && !matches(current, boundIdentity, Object.keys(boundIdentity)))) return null;
    return current;
  }

  function scopeFor(identity, { provider, version, digest }, operation) {
    return Object.freeze({ ...identity, provider, version, digest, operation });
  }

  function record(input) {
    try {
      if (!exactFields(input, observationFields)) return false;
      const { id, scope, state, issuedAtMs, expiresAtMs } = input;
      if (typeof id !== 'string' || !observationId.test(id)) return false;
      const operation = scope?.operation;
      const release = releases.get(scope?.provider);
      if (!release || !states.get(operation)?.has(state)) return false;
      const identity = currentIdentity();
      if (!identity) return false;
      const expected = scopeFor(identity, release, operation);
      const fields = Object.keys(expected);
      if (!exactFields(scope, fields) || !matches(scope, expected, fields) || evaluateGrant(expected) !== true ||
          (operation === account && evaluateGrant(scopeFor(identity, release, setup)) !== true)) return false;
      const now = clock();
      if (!isCurrent({ issuedAtMs, expiresAtMs }, now)) return false;

      boundIdentity ??= Object.freeze({ ...identity });
      const key = `${release.provider}:${operation}`;
      if (!records.has(key)) records.set(key, { recent: new Map(), latest: null });
      const slot = records.get(key);
      // Retain IDs through the full freshness window, even when their result expires sooner.
      for (const [seenId, seen] of slot.recent) {
        if (now - seen.issuedAtMs >= PROVIDER_OBSERVATION_MAX_AGE_MS) slot.recent.delete(seenId);
      }
      const previous = slot.recent.get(id);
      if (previous) {
        if (!previous.conflict && previous.state === state && previous.issuedAtMs === issuedAtMs &&
            previous.expiresAtMs === expiresAtMs) return true;
        previous.conflict = true;
        return false;
      }
      if (slot.recent.size >= maxRecentObservations || (slot.latest && issuedAtMs < slot.latest.issuedAtMs)) return false;
      const observation = { id, state, issuedAtMs, expiresAtMs };
      slot.recent.set(id, observation);
      slot.latest = observation;
      return true;
    } catch {
      return false;
    }
  }

  function approvedObservations(identity, release) {
    try {
      const { provider } = release;
      const installation = records.get(`${provider}:${setup}`)?.latest;
      if (!installation || installation.conflict || installation.discarded ||
          evaluateGrant(scopeFor(identity, release, setup)) !== true) return null;
      const auth = records.get(`${provider}:${account}`)?.latest;
      const approvedAccount = installation.state === 'installed' && auth && !auth.conflict && !auth.discarded &&
        auth.id === installation.id && auth.issuedAtMs >= installation.issuedAtMs &&
        evaluateGrant(scopeFor(identity, release, account)) === true;
      return { release, installation, auth: approvedAccount ? auth : null };
    } catch {
      return null;
    }
  }

  function project(target, pinnedIdentity) {
    try {
      if (!exactFields(target, targetFields)) return [];
      const identity = currentIdentity();
      if (!identity || !matches(target, identity, targetFields) ||
          (pinnedIdentity && !matches(identity, pinnedIdentity, Object.keys(pinnedIdentity)))) return [];
      const approved = PROVIDER_RELEASE_CATALOG.map(release => approvedObservations(identity, release)).filter(Boolean);
      const now = clock();
      return approved.filter(({ installation }) => isCurrent(installation, now)).map(({ release, installation, auth }) => ({
        ...target, provider: release.provider, version: release.version,
        installation: installation.state, installationObservedAtMs: installation.issuedAtMs,
        ...(auth && isCurrent(auth, now) ? { account: auth.state, accountObservedAtMs: auth.issuedAtMs } : { account: 'unknown' }),
      }));
    } catch {
      return [];
    }
  }

  function read(target) {
    return project(target);
  }

  // Read-only view over this store. The trusted launcher supplies the live
  // owner-selected registration reader, backed by the same registration authority.
  function createRegisteredReader(readRegisteredTarget) {
    try {
      if (typeof readRegisteredTarget !== 'function') return null;
      const identity = currentIdentity();
      if (!identity) return null;
      const pinnedIdentity = Object.freeze({ ...identity });
      const { runnerId, endpointId, profileId } = pinnedIdentity;
      const providerStateTarget = Object.freeze({ runnerId, endpointId, profileId });

      async function readProviderObservations(target) {
        try {
          if (!exactFields(target, targetFields) || !matches(target, providerStateTarget, targetFields)) return [];
          const registered = await readRegisteredTarget();
          if (!matches(registered, pinnedIdentity, registeredTargetFields)) return [];
          return project(providerStateTarget, pinnedIdentity);
        } catch {
          return [];
        }
      }

      return Object.freeze({ providerStateTarget, readProviderObservations });
    } catch {
      return null;
    }
  }

  function discard(provider) {
    for (const operation of states.keys()) {
      const latest = records.get(`${provider}:${operation}`)?.latest;
      if (latest) latest.discarded = true;
    }
  }

  return Object.freeze({ record, read, discard, createRegisteredReader });
}
