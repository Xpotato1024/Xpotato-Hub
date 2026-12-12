import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { isIP } from 'node:net';
import { performance } from 'node:perf_hooks';
import { types } from 'node:util';
import { reserveOwnerBootstrapClaimStore } from './owner-store-lock.mjs';

const claimLifetime = 10 * 60 * 1000;
const dnsName = /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

// Provision explicitly on the protected database before enabling a caller.
export const ownerBootstrapClaimSchema = `
  CREATE TABLE IF NOT EXISTS main.owner_bootstrap_claims (
    issuer TEXT NOT NULL,
    origin TEXT NOT NULL,
    rp_id TEXT NOT NULL,
    digest BLOB NOT NULL CHECK (length(digest) = 32),
    expires_at INTEGER NOT NULL CHECK (expires_at > 0),
    generation BLOB NOT NULL CHECK (length(generation) = 32),
    PRIMARY KEY (issuer, origin, rp_id)
  ) STRICT;
`;

function ownValues(input, keys) {
  if (!input || typeof input !== 'object' || types.isProxy(input)) return undefined;
  const prototype = Object.getPrototypeOf(input);
  if (prototype !== Object.prototype && prototype !== null) return undefined;

  const properties = Object.getOwnPropertyDescriptors(input);
  if (Reflect.ownKeys(properties).length !== keys.length) return undefined;
  const descriptors = keys.map(key => Object.hasOwn(properties, key) && properties[key]);
  if (!descriptors.every(property => property && Object.hasOwn(property, 'value'))) return undefined;
  return descriptors.map(property => property.value);
}

export function canonicalOwnerBootstrapScope(input) {
  const values = ownValues(input, ['issuer', 'origin', 'rpID']);
  if (!values) return undefined;
  const [issuer, origin, rpID] = values;
  if (issuer !== 'hub-owner' || typeof origin !== 'string' ||
      typeof rpID !== 'string' || !dnsName.test(rpID)) return undefined;

  const url = URL.parse(origin);
  if (!url || url.protocol !== 'https:' || url.origin !== origin ||
      !dnsName.test(url.hostname) || isIP(url.hostname) ||
      (url.hostname !== rpID && !url.hostname.endsWith('.' + rpID))) return undefined;

  return Object.freeze({ issuer, origin, rpID });
}

function canonicalBase64url(value, maxLength) {
  return typeof value === 'string' && value.length <= maxLength &&
    /^[A-Za-z0-9_-]+$/.test(value) && Buffer.from(value, 'base64url').toString('base64url') === value;
}

function digest(secret) {
  return createHash('sha256').update(secret, 'ascii').digest();
}

function explicitlyAccepted(result) {
  if (types.isPromise(result)) {
    // A rejected callback must not become an unhandled rejection.
    Promise.prototype.then.call(result, undefined, () => {});
  }
  return result === true;
}

/**
 * The caller obtains the provisioned sidecar through the trusted platform
 * adapter and supplies its acquired owner store lock and authoritative scope.
 * The credential connection must be protected, dedicated, and ready.
 * The caller retains responsibility for the lock and credential connection.
 * Each lock acquisition supports one bootstrap store.
 * verifyLocalConsent must independently verify local consent and return true.
 * Pending claims belong to the issuing store instance. After a process restart,
 * a fresh local consent operation is required to issue another claim.
 * The optional trusted clock supplies nonnegative, nondecreasing integer
 * milliseconds with enough safe-integer headroom for a full claim lifetime.
 * Before consume, the caller verifies WebAuthn registration for the recipient.
 * The persistence callback must write via its synchronous insert capability
 * and return true. It must not manage the connection or perform side effects.
 */
export function createOwnerBootstrapClaimStore(
  ownerStoreLock, deployment, verifyLocalConsent, monotonicNow = () => Math.floor(performance.now()),
  consumeVerifiedHostConsent,
) {
  const scope = canonicalOwnerBootstrapScope(deployment);
  const hostConsent = consumeVerifiedHostConsent !== undefined;
  if (!scope || typeof monotonicNow !== 'function' ||
      (hostConsent ? verifyLocalConsent !== undefined || typeof consumeVerifiedHostConsent !== 'function' ||
        types.isAsyncFunction(consumeVerifiedHostConsent) : typeof verifyLocalConsent !== 'function') ||
      !reserveOwnerBootstrapClaimStore(ownerStoreLock)) {
    throw new TypeError('Invalid owner bootstrap configuration');
  }

  const bindings = [scope.issuer, scope.origin, scope.rpID];
  const generation = randomBytes(32);
  let busy = false;
  let rollbackFailed = false;
  let lastClockReading = 0;

  function readClock() {
    const now = monotonicNow();
    if (!Number.isSafeInteger(now) || now < lastClockReading ||
        now > Number.MAX_SAFE_INTEGER - claimLifetime) {
      throw new RangeError('Invalid owner bootstrap clock reading');
    }
    lastClockReading = now;
    return now;
  }

  function exclusively(operation) {
    if (busy || rollbackFailed) return undefined;
    busy = true;
    try {
      return operation();
    } catch {
      return undefined;
    } finally {
      busy = false;
    }
  }

  function transaction(operation) {
    const db = ownerStoreLock.requireDatabase();
    // A failed BEGIN must not roll back a transaction owned by the caller.
    db.exec('BEGIN IMMEDIATE');
    let committed = false;
    try {
      const result = operation(db);
      if (result === undefined || readClock() >= result.expiresAt) return undefined;
      ownerStoreLock.requireDatabase();
      db.exec('COMMIT');
      committed = true;
      return result.value;
    } finally {
      if (!committed) {
        try {
          db.exec('ROLLBACK');
        } catch {
          rollbackFailed = true;
        }
      }
    }
  }

  function ownerExists(db) {
    return db.prepare(`
      SELECT 1 FROM main.owner_passkey_credentials
      WHERE issuer COLLATE BINARY = ? AND origin COLLATE BINARY = ? AND rp_id COLLATE BINARY = ?
      LIMIT 1
    `).get(...bindings) !== undefined;
  }

  // Optional trusted embedding only. The port independently proves the
  // pinned operator, this exact scope and current operation, and atomically
  // spends its own opaque receipt. No ambient mode or local-session fallback.
  // If the canonical claim transaction fails afterward, require fresh consent.
  function issue(receipt) {
    if (hostConsent ? arguments.length !== 1 || receipt == null : arguments.length !== 0) return undefined;
    return exclusively(() => {
      ownerStoreLock.requireDatabase();
      if (!hostConsent && !explicitlyAccepted(verifyLocalConsent(scope))) return undefined;
      return transaction(db => {
        if (ownerExists(db)) return undefined;
        const now = readClock();
        const expiresAt = now + claimLifetime;
        const secret = randomBytes(32).toString('base64url');
        const result = db.prepare(`
          INSERT INTO main.owner_bootstrap_claims (issuer, origin, rp_id, digest, expires_at, generation)
          VALUES (?, ?, ?, ?, ?, ?)
          ON CONFLICT (issuer, origin, rp_id) DO UPDATE
          SET digest = excluded.digest, expires_at = excluded.expires_at, generation = excluded.generation
          WHERE generation <> excluded.generation
             OR (typeof(expires_at) = 'integer' AND expires_at BETWEEN 1 AND ?)
        `).run(...bindings, digest(secret), expiresAt, generation, now);
        if (result.changes !== 1) return undefined;
        if (hostConsent && !explicitlyAccepted(consumeVerifiedHostConsent(receipt, scope))) return undefined;
        return { value: secret, expiresAt };
      });
    });
  }

  function consume(secret, recipient, persistCredential) {
    const values = ownValues(recipient, ['issuer', 'origin', 'rpID']);
    if (!values || !values.every((value, index) => value === bindings[index]) ||
        typeof persistCredential !== 'function' || !canonicalBase64url(secret, 43) ||
        secret.length !== 43) return false;

    return exclusively(() => transaction(db => {
      if (ownerExists(db)) return undefined;
      const claim = db.prepare(`
        SELECT digest, expires_at FROM main.owner_bootstrap_claims
        WHERE issuer COLLATE BINARY = ? AND origin COLLATE BINARY = ? AND rp_id COLLATE BINARY = ?
          AND generation = ?
      `).get(...bindings, generation);
      const now = readClock();
      if (!claim || !Number.isSafeInteger(claim.expires_at) ||
          claim.expires_at <= now || claim.expires_at > now + claimLifetime ||
          !types.isUint8Array(claim.digest) || claim.digest.length !== 32 ||
          !timingSafeEqual(claim.digest, digest(secret))) return undefined;

      const deleted = db.prepare(`
        DELETE FROM main.owner_bootstrap_claims
        WHERE issuer COLLATE BINARY = ? AND origin COLLATE BINARY = ? AND rp_id COLLATE BINARY = ?
          AND generation = ?
      `).run(...bindings, generation);
      if (deleted.changes !== 1) return undefined;

      let open = true;
      let attempts = 0;
      let inserted = false;
      function insertCredential(credential) {
        if (!open || ++attempts !== 1) return false;
        const fields = ownValues(credential, ['id', 'version', 'publicKey', 'counter']);
        if (!fields) return false;
        const [id, version, publicKey, counter] = fields;
        if (!canonicalBase64url(id, 1364) || typeof version !== 'string' ||
            !version.length || version.includes('\0') || !types.isUint8Array(publicKey) ||
            !publicKey.length || !Number.isInteger(counter) || counter < 0 ||
            counter > 0xffffffff) return false;

        const result = db.prepare(`
          INSERT INTO main.owner_passkey_credentials
            (issuer, origin, rp_id, credential_id, version, public_key, counter, active)
          VALUES (?, ?, ?, ?, ?, ?, ?, 1)
        `).run(...bindings, id, version, publicKey, counter);
        inserted = result.changes === 1;
        return inserted;
      }

      try {
        if (!explicitlyAccepted(persistCredential(insertCredential)) ||
            !inserted || attempts !== 1 || !ownerExists(db)) return undefined;
        return { value: true, expiresAt: claim.expires_at };
      } finally {
        open = false;
      }
    })) === true;
  }

  return Object.freeze({ issue, consume });
}
