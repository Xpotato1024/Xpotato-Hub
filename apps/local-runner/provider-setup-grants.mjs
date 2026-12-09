import { closeSync, constants, fstatSync, openSync, readSync } from 'node:fs';
import { join, parse } from 'node:path';
import { validId } from './protocol.mjs';
import { PROVIDER_RELEASE_CATALOG } from './provider-release-catalog.mjs';
import { identity, inspect, localPath, rejectGitAncestors, version } from './workspace-paths.mjs';
import { readCurrentProtectedProviderGrants, readProtectedProviderGrantSnapshot } from './provider-grant-directory-reader.mjs';
import { verifyProviderGrantDirectoryPolicy } from './provider-grant-directory-policy.mjs';

const releases = new Map(PROVIDER_RELEASE_CATALOG.map(release => [release.provider, release]));
const operations = new Set(['provider-setup', 'provider-account-consent']);
const scopeFields = ['runnerId', 'endpointId', 'certificateFingerprint', 'executionIdentity', 'profileId',
  'installMode', 'userDataDirectory', 'provider', 'version', 'digest', 'operation'];
const grantFields = ['scope', 'state', 'grantedBy', 'expiresAtMs'];
const safeId = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,99}$/u;
const maxBytes = 64 * 1024;

function exactFields(value, fields) {
  return value && typeof value === 'object' && !Array.isArray(value) &&
    Object.keys(value).length === fields.length && fields.every(field => Object.hasOwn(value, field));
}

function validScope(scope) {
  return exactFields(scope, scopeFields) && scopeFields.every(field => typeof scope[field] === 'string') &&
    validId(scope.runnerId) && safeId.test(scope.endpointId) && safeId.test(scope.profileId) &&
    /^(?:[0-9A-F]{2}:){31}[0-9A-F]{2}$/u.test(scope.certificateFingerprint) &&
    /^S-1-\d+(?:-\d+)+$/u.test(scope.executionIdentity) && scope.installMode === 'user' &&
    localPath(scope.userDataDirectory) === scope.userDataDirectory &&
    parse(scope.userDataDirectory).root !== scope.userDataDirectory &&
    releases.has(scope.provider) && operations.has(scope.operation) &&
    /^[0-9]+\.[0-9]+\.[0-9]+$/u.test(scope.version) && /^(?:[a-f0-9]{64}|[a-f0-9]{128})$/u.test(scope.digest);
}

const scopeKey = scope => JSON.stringify(scopeFields.map(field => scope[field]));

function indexGrants(text) {
  const store = JSON.parse(text);
  if (!exactFields(store, ['schemaVersion', 'grants']) || store.schemaVersion !== 1 || !Array.isArray(store.grants)) return null;
  const grants = new Map();
  for (const grant of store.grants) {
    if (!exactFields(grant, grantFields) || !validScope(grant.scope) ||
        (grant.state !== 'active' && grant.state !== 'revoked') ||
        typeof grant.grantedBy !== 'string' || !safeId.test(grant.grantedBy) ||
        !Number.isSafeInteger(grant.expiresAtMs) || grant.expiresAtMs <= 0) return null;
    const current = scopeKey(grant.scope);
    if (grants.has(current)) return null;
    grants.set(current, grant);
  }

  // JSON.parse collapses duplicate object keys. Every object in the validated
  // shape has a known field count, so any extra key token invalidates the file.
  let keys = 0;
  for (const [, colon] of text.matchAll(/"(?:[^"\\]|\\[\s\S])*"(\s*:)?/gu)) {
    if (colon) keys++;
  }
  return keys === 2 + store.grants.length * (grantFields.length + scopeFields.length) ? grants : null;
}

function findGrant(text, key) {
  return indexGrants(text)?.get(key) ?? null;
}

export function readProtectedCodexLoginDeadline(record, protectedDirectory, windowsOptions, clock = Date.now) {
  return readProtectedProviderSetupDeadline('codex', record, protectedDirectory, windowsOptions, clock);
}

export async function readProtectedProviderSetupDeadline(provider, record, protectedDirectory, windowsOptions, clock = Date.now) {
  const grants = await readProtectedProviderGrantDeadlines(provider, record, protectedDirectory, windowsOptions, clock);
  if (grants?.setup && grants.account) return Math.min(grants.setup, grants.account);
}

export async function readProtectedProviderGrantDeadlines(provider, record, protectedDirectory, windowsOptions, clock = Date.now) {
  const release = releases.get(provider);
  if (!release) return;
  const { runnerId, endpointId, profileId, ownerSid, certificateFingerprint, grantOwnerId } = record;
  const { version, digest } = release;
  const policy = { protectedDirectory, expectedOwnerSid: ownerSid, trustedSids: ['S-1-5-18', 'S-1-5-32-544'] };
  const scope = { runnerId, endpointId, profileId, executionIdentity: ownerSid, certificateFingerprint,
    installMode: 'user', userDataDirectory: protectedDirectory, provider, version, digest };
  const result = await readProtectedProviderGrantSnapshot(protectedDirectory, ownerSid, windowsOptions);
  if (!result || !verifyProviderGrantDirectoryPolicy(policy, result.snapshot)) return;
  try {
    const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(result.bytes);
    const now = clock();
    const deadline = operation => {
      const grant = findGrant(text, scopeKey({ ...scope, operation }));
      if (grant?.state === 'active' && grant.grantedBy === grantOwnerId && grant.expiresAtMs > now) return grant.expiresAtMs;
    };
    return { setup: deadline('provider-setup'), account: deadline('provider-account-consent') };
  } catch {
    // Invalid authority data cannot confirm approval.
  }
}

export async function readProtectedProviderApprovalOverview(record, protectedDirectory, windowsOptions) {
  try {
    const { runnerId, endpointId, profileId, ownerSid, certificateFingerprint, grantOwnerId } = record;
    const policy = { protectedDirectory, expectedOwnerSid: ownerSid, trustedSids: ['S-1-5-18', 'S-1-5-32-544'] };
    const result = await readProtectedProviderGrantSnapshot(protectedDirectory, ownerSid, windowsOptions);
    if (!result || !verifyProviderGrantDirectoryPolicy(policy, result.snapshot)) return;
    const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(result.bytes);
    const grants = indexGrants(text);
    if (!grants) return;
    const scope = { runnerId, endpointId, profileId, executionIdentity: ownerSid, certificateFingerprint,
      installMode: 'user', userDataDirectory: protectedDirectory };
    return Object.fromEntries(PROVIDER_RELEASE_CATALOG.map(({ provider, version, digest }) => {
      const deadline = operation => {
        const grant = grants.get(scopeKey({ ...scope, provider, version, digest, operation }));
        if (grant?.state === 'active' && grant.grantedBy === grantOwnerId) return grant.expiresAtMs;
      };
      return [provider, { setup: deadline('provider-setup'), account: deadline('provider-account-consent') }];
    }));
  } catch {
    // Unavailable or invalid authority cannot confirm approval.
  }
}

export function projectProviderApprovals(deadlines, now = Date.now()) {
  const active = deadline => Number.isSafeInteger(deadline) && deadline > now;
  return Object.fromEntries(PROVIDER_RELEASE_CATALOG.map(({ provider }) => {
    const grants = deadlines?.[provider];
    return [provider, { setup: active(grants?.setup), account: active(grants?.account) }];
  }));
}

export function createProtectedProviderGrantLookup(protectedDirectory, expectedOwnerSid, windowsOptions) {
  const policy = { protectedDirectory, expectedOwnerSid, trustedSids: ['S-1-5-18', 'S-1-5-32-544'] };
  return scope => {
    try {
      if (!validScope(scope)) return null;
      const result = readCurrentProtectedProviderGrants(protectedDirectory, expectedOwnerSid, windowsOptions);
      if (!result || !verifyProviderGrantDirectoryPolicy(policy, result.snapshot)) return null;
      const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(result.bytes);
      return findGrant(text, scopeKey(scope));
    } catch {
      return null;
    }
  };
}

function readGrants(path) {
  const before = inspect(path, 'isFile');
  if (before.size < 1n || before.size > BigInt(maxBytes)) return null;
  const fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  try {
    const snapshot = version(before);
    const opened = fstatSync(fd, { bigint: true });
    if (!opened.isFile() || opened.nlink !== 1n || version(opened) !== snapshot) return null;
    const bytes = Buffer.alloc(Number(before.size) + 1);
    let offset = 0;
    while (offset < bytes.length) {
      const count = readSync(fd, bytes, offset, bytes.length - offset, offset);
      if (count === 0) break;
      offset += count;
    }
    if (offset !== bytes.length - 1 || version(fstatSync(fd, { bigint: true })) !== snapshot ||
        version(inspect(path, 'isFile')) !== snapshot) return null;
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes.subarray(0, offset));
  } finally {
    closeSync(fd);
  }
}

// Trusted local launch only. The launcher must verify OS ownership and ACLs
// for the protected directory, its path and the published file, and keep it
// outside browser-served paths. The synchronous verifier must confirm that
// boundary on each read. Node path and file identity checks cannot prove ACLs.
// The owner publishes complete { schemaVersion: 1, grants: [{ scope, state,
// grantedBy, expiresAtMs }] } snapshots by atomic replacement. Store only
// approval metadata. Supply the returned lookup to createProviderRegisteredContext.
export function createProviderSetupGrantLookup({ protectedDirectory, verifyOwnerDirectory } = {}, { clock = Date.now } = {}) {
  let directory;
  let directoryId;
  function trustedDirectory() {
    if (verifyOwnerDirectory(directory) !== true) return null;
    rejectGitAncestors(directory);
    return identity(inspect(directory, 'isDirectory'));
  }
  try {
    if (typeof verifyOwnerDirectory !== 'function' || typeof clock !== 'function') return null;
    directory = localPath(protectedDirectory);
    if (directory !== protectedDirectory || parse(directory).root === directory) return null;
    directoryId = trustedDirectory();
    if (!directoryId) return null;
  } catch {
    return null;
  }
  const path = join(directory, 'provider-setup-grants.json');

  return function lookupGrant(scope) {
    try {
      if (!validScope(scope)) return null;
      const release = releases.get(scope.provider);
      if (release.version !== scope.version || release.digest !== scope.digest || trustedDirectory() !== directoryId) return null;
      const current = readGrants(path);
      if (current === null || trustedDirectory() !== directoryId) return null;
      const grant = findGrant(current, scopeKey(scope));
      const now = clock();
      if (grant?.state === 'active' && Number.isSafeInteger(now) && now >= 0 && grant.expiresAtMs > now) {
        Object.freeze(grant.scope);
        return Object.freeze(grant);
      }
    } catch {
      // An unavailable or invalid authority never confirms an approval.
    }
    return null;
  };
}
