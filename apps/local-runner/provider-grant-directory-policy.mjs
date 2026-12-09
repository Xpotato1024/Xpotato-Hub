import { win32 } from 'node:path';
import { ownerBindingFilename } from './provider-owner-binding.mjs';
import { providerLaunchFilename, providerRunnerFilename } from './provider-grant-directory-reader.mjs';

const grantFilename = 'provider-setup-grants.json';
const sidPattern = /^S-1-(?:0|[1-9][0-9]{0,14})(?:-(?:0|[1-9][0-9]{0,9})){1,15}$/u;
const approvedTrustee = /^(?:S-1-5-(?:18|32-544)|S-1-5-21-(?:[0-9]+-){3}[0-9]+|S-1-5-80-(?:[0-9]+-){4}[0-9]+)$/u;
const deviceName = /^(?:con|prn|aux|nul|conin\$|conout\$|(?:com|lpt)[0-9¹²³]) *(?:\.|$)/iu;

// Win32 file/directory access masks. Generic or reserved bits require a
// different collector contract, so they are rejected even for trusted SIDs.
const fileAccess = 0x001f01ff;
const readAndTraverse = 0x001200a9; // READ_CONTROL, SYNCHRONIZE, read data/EA/attributes, execute/traverse
const inheritanceFlags = 0x1f; // object/container inherit, no-propagate, inherit-only, inherited
const inherited = 0x10;

function exactFields(value, fields) {
  return value !== null && typeof value === 'object' && !Array.isArray(value) &&
    Object.keys(value).length === fields.length && fields.every(field => Object.hasOwn(value, field));
}

function validSid(value) {
  if (typeof value !== 'string' || value !== value.trim() || !sidPattern.test(value)) return false;
  const [authority, ...parts] = value.slice(4).split('-');
  return Number(authority) <= 0xffffffffffff && parts.every(part => Number(part) <= 0xffffffff);
}

function validTrustee(value) {
  return validSid(value) && approvedTrustee.test(value);
}

function canonicalDirectory(path) {
  return typeof path === 'string' && /^[A-Za-z]:\\[^\\]/u.test(path) &&
    !/[\x00-\x1f\x7f/:"<>|?*]/u.test(path.slice(2)) && win32.normalize(path) === path &&
    path.slice(3).split('\\').every(part => part && !/[ .]$/u.test(part) && !deviceName.test(part));
}

function validBits(value, allowed) {
  return Number.isInteger(value) && value >= 0 && value <= allowed && (value & ~allowed) === 0;
}

function safeAce(ace, trusted, { directory, daclProtected, managed }) {
  if (!exactFields(ace, ['type', 'sid', 'mask', 'flags']) ||
      (ace.type !== 'allow' && ace.type !== 'deny') || !validSid(ace.sid) ||
      !validBits(ace.mask, fileAccess) || ace.mask === 0 || !validBits(ace.flags, inheritanceFlags) ||
      ((ace.flags & 0x0c) !== 0 && (ace.flags & 0x03) === 0) ||
      (daclProtected && (ace.flags & inherited) !== 0) ||
      (!directory && ace.flags !== 0 && !(managed && ace.flags === inherited))) return false;

  // Do not use deny ACEs or inheritance flags to discount an unsafe allow.
  return ace.type === 'deny' || trusted.has(ace.sid) || (ace.mask & ~readAndTraverse) === 0;
}

function entryRejectionReason(entry, path, kind, trusted, expectedOwnerSid, managed) {
  const protectedEntry = expectedOwnerSid !== undefined;
  if (!exactFields(entry, ['path', 'kind', 'reparsePoint', 'ownerSid', 'daclProtected', 'daclCanonical', 'aces'])) {
    return 'entry-shape';
  }
  if (entry.path !== path || entry.kind !== kind) return 'path-or-kind';
  if (entry.reparsePoint !== false) return 'reparse';
  if (!trusted.has(entry.ownerSid) || (protectedEntry && entry.ownerSid !== expectedOwnerSid)) return 'owner';
  if (typeof entry.daclProtected !== 'boolean' || (protectedEntry && !managed && !entry.daclProtected) ||
      entry.daclCanonical !== true || !Array.isArray(entry.aces) || entry.aces.length === 0) return 'dacl';

  const inheritance = { directory: kind === 'directory', daclProtected: entry.daclProtected, managed };
  for (const ace of entry.aces) {
    if (!safeAce(ace, trusted, inheritance)) return 'ace';
  }
}

// Pure integrity check for normalized, plain-data snapshots. A collector must
// prove a canonical fixed local path, attributes and the complete raw DACL of
// every entry. Only simple ACCESS_ALLOWED/ACCESS_DENIED ACEs map to allow/deny.
// A null/absent DACL or a lossy summary (e.g. Get-Acl's formatted Access) cannot
// supply this evidence. File identity, hard links and races are caller concerns.
// The caller independently pins the owner and approves every trusted SID.
export function verifyProviderGrantDirectoryPolicy(policy, snapshot) {
  return verifyDirectoryPolicy(policy, snapshot, grantFilename);
}

export function verifyProviderOwnerBindingPolicy(policy, snapshot) {
  return verifyDirectoryPolicy(policy, snapshot, ownerBindingFilename);
}

export function inspectProviderOwnerBindingPolicyFixture(policy, snapshot) {
  let rejectedEntry;
  let rejectedReason;
  const verified = verifyDirectoryPolicy(policy, snapshot, ownerBindingFilename, false, (index, count, reason) => {
    if (index === 0) rejectedEntry = 'volume-root';
    else if (index === count - 2) rejectedEntry = 'app directory';
    else if (index === count - 1) rejectedEntry = 'selector';
    else rejectedEntry = `profile-ancestor-${index}`;
    rejectedReason = reason;
  });
  return { verified, rejectedEntry, rejectedReason };
}

export function verifyProviderLaunchPolicy(policy, snapshot) {
  return verifyDirectoryPolicy(policy, snapshot, providerLaunchFilename);
}

export function verifyProviderRunnerReferencesPolicy(policy, snapshot) {
  return verifyDirectoryPolicy(policy, snapshot, providerRunnerFilename);
}

export function verifyProviderArtifactPolicy(policy, snapshot, filename, { privateFile = false, managed = false } = {}) {
  if (!verifyDirectoryPolicy(policy, snapshot, filename, managed)) return false;
  const trusted = new Set([policy.expectedOwnerSid, ...policy.trustedSids]);
  return !privateFile || snapshot.entries.at(-1).aces.every(ace => ace.type === 'deny' || trusted.has(ace.sid));
}

function verifyDirectoryPolicy(policy, snapshot, filename, managed = false, onRejectedEntry) {
  if (!exactFields(policy, ['protectedDirectory', 'expectedOwnerSid', 'trustedSids']) ||
      !exactFields(snapshot, ['fixedLocalVolume', 'entries']) || snapshot.fixedLocalVolume !== true ||
      !Array.isArray(snapshot.entries)) return false;

  const { protectedDirectory, expectedOwnerSid, trustedSids } = policy;
  if (!canonicalDirectory(protectedDirectory) || !validTrustee(expectedOwnerSid) ||
      !Array.isArray(trustedSids)) return false;
  const trusted = new Set([expectedOwnerSid]);
  for (const sid of trustedSids) {
    if (!validTrustee(sid)) return false;
    trusted.add(sid);
  }

  const paths = [win32.join(protectedDirectory, filename)];
  for (let path = protectedDirectory; ; path = win32.dirname(path)) {
    paths.push(path);
    if (path === win32.dirname(path)) break;
  }
  if (snapshot.entries.length !== paths.length) return false;
  for (const [index, path] of paths.reverse().entries()) {
    const isFile = index === paths.length - 1;
    const owner = index >= paths.length - 2 ? expectedOwnerSid : undefined;
    const reason = entryRejectionReason(snapshot.entries[index], path, isFile ? 'file' : 'directory', trusted, owner, managed);
    if (reason !== undefined) {
      onRejectedEntry?.(index, paths.length, reason);
      return false;
    }
  }
  return true;
}
