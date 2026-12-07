import { parse } from 'node:path';
import { validId } from './protocol.mjs';
import { PROVIDER_RELEASE_CATALOG } from './provider-release-catalog.mjs';
import { localPath } from './workspace-paths.mjs';

const releases = new Map(PROVIDER_RELEASE_CATALOG.map(release => [release.provider, release]));
const operations = new Set(['provider-setup', 'provider-account-consent']);
const executionFields = ['executionIdentity', 'profileId', 'installMode', 'userDataDirectory'];
const identityFields = ['runnerId', 'endpointId', 'certificateFingerprint', ...executionFields];
const scopeFields = [...identityFields, 'provider', 'version', 'digest', 'operation'];
const safeId = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,99}$/u;
const sid = /^S-1-\d+(?:-\d+)+$/u;
const fingerprint256 = /^(?:[0-9A-F]{2}:){31}[0-9A-F]{2}$/u;

function nonempty(value) {
  return typeof value === 'string' && value !== '' && value.trim() === value;
}

function matches(value, expected, fields) {
  return Boolean(value && fields.every(field => Object.hasOwn(value, field) && value[field] === expected[field]));
}

function sameScope(value, expected) {
  return Boolean(value && Object.keys(value).length === scopeFields.length && matches(value, expected, scopeFields));
}

function activeRegistration(status, identity) {
  return matches(status, {
    runner: identity.runnerId, fingerprint: identity.certificateFingerprint, state: 'active',
  }, ['runner', 'fingerprint', 'state']);
}

// Contract only. The trusted launch code must pin the local settings and obtain
// startupStatus with the fixed Runner CA and certificate. Subsequent synchronous
// status reads must consult that same Hub's registration authority and check the
// pinned certificate's validity each time. A startup reply cannot serve as that reader.
// The process-token SID and verified local profile/path come from an independent
// local reader. lookupGrant must read the current owner approval for the exact scope
// and return { scope, state, grantedBy, expiresAtMs }; unavailable reads deny.
// The production readers and launch wiring are not supplied by this module.
export function createProviderRegisteredContext({
  enabled, expectedIdentity, startupStatus, readRegistrationStatus, readLocalExecution, lookupGrant,
} = {}, { clock = Date.now } = {}) {
  let identity;
  let execution;
  let registrationKey;
  try {
    if (enabled === true && [readRegistrationStatus, readLocalExecution, lookupGrant, clock]
      .every(reader => typeof reader === 'function')) {
      const expected = Object.fromEntries(identityFields.map(field => [field, expectedIdentity?.[field]]));
      if (Object.values(expected).every(nonempty) && validId(expected.runnerId) && safeId.test(expected.endpointId) &&
          safeId.test(expected.profileId) && fingerprint256.test(expected.certificateFingerprint) &&
          sid.test(expected.executionIdentity) && expected.installMode === 'user' &&
          localPath(expected.userDataDirectory) === expected.userDataDirectory &&
          parse(expected.userDataDirectory).root !== expected.userDataDirectory &&
          activeRegistration(startupStatus, expected)) {
        identity = Object.freeze(expected);
        execution = Object.freeze(Object.fromEntries(executionFields.map(field => [field, identity[field]])));
        registrationKey = Object.freeze({ runner: identity.runnerId, fingerprint: identity.certificateFingerprint });
      }
    }
  } catch {
    // Invalid or unavailable launch settings leave the adapter disabled.
  }

  function readExecutionContext() {
    try {
      return identity && matches(readLocalExecution(), execution, executionFields) ? execution : null;
    } catch {
      return null;
    }
  }

  function readRegisteredIdentity() {
    try {
      return readExecutionContext() && activeRegistration(readRegistrationStatus(registrationKey), identity) ? identity : null;
    } catch {
      return null;
    }
  }

  function evaluateGrant(scope) {
    try {
      const current = readRegisteredIdentity();
      if (!current) return false;
      const { provider, version, digest, operation } = scope;
      const release = releases.get(provider);
      if (!operations.has(operation) || !release || version !== release.version || digest !== release.digest) return false;
      const expected = Object.freeze({ ...current, provider, version, digest, operation });
      if (!sameScope(scope, expected)) return false;
      const grant = lookupGrant(expected);
      const now = clock();
      return grant?.state === 'active' && nonempty(grant.grantedBy) && sameScope(grant.scope, expected) &&
        Number.isSafeInteger(now) && now >= 0 && Number.isSafeInteger(grant.expiresAtMs) && grant.expiresAtMs > now;
    } catch {
      return false;
    }
  }

  return Object.freeze({ readRegisteredIdentity, readExecutionContext, evaluateGrant });
}
