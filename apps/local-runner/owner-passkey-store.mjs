import { randomBytes, randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { validCertificateFingerprint, validId } from './protocol.mjs';

const ttlMs = 120_000;
const isCounter = value => Number.isInteger(value) && value >= 0 && value <= 0xffffffff;
const isTime = value => Number.isSafeInteger(value) && value >= 0;

const schema = `
  CREATE TABLE IF NOT EXISTS main.owner_passkey_credentials (
    issuer TEXT NOT NULL, origin TEXT NOT NULL, rp_id TEXT NOT NULL,
    credential_id TEXT NOT NULL, version TEXT NOT NULL CHECK (length(version) > 0),
    public_key BLOB NOT NULL CHECK (length(public_key) > 0),
    counter INTEGER NOT NULL CHECK (counter BETWEEN 0 AND 4294967295),
    active INTEGER NOT NULL CHECK (active IN (0, 1)),
    PRIMARY KEY (issuer, origin, rp_id, credential_id)
  ) STRICT;
  CREATE TABLE IF NOT EXISTS main.owner_passkey_challenges (
    id TEXT PRIMARY KEY, value TEXT NOT NULL UNIQUE,
    issuer TEXT NOT NULL, origin TEXT NOT NULL, rp_id TEXT NOT NULL,
    credential_id TEXT NOT NULL, credential_version TEXT NOT NULL,
    action TEXT NOT NULL CHECK (action IN ('approve', 'revoke')),
    case_id TEXT NOT NULL, queue_id TEXT NOT NULL, runner TEXT NOT NULL, fingerprint TEXT NOT NULL,
    expires_at INTEGER NOT NULL CHECK (expires_at >= 0),
    spent INTEGER NOT NULL DEFAULT 0 CHECK (spent IN (0, 1))
  ) STRICT;
`;

const credentialScope = `
  c.issuer = :issuer AND c.origin = :origin AND c.rp_id = :rpID
    AND c.credential_id = :credentialId
`;
const currentTarget = `
  EXISTS (SELECT 1 FROM main.correction_queue_identity WHERE singleton = 1 AND id = :queueId)
  AND EXISTS (
    SELECT 1 FROM main.runners AS r JOIN main.invitations AS i ON i.runner = r.runner
    WHERE r.runner = :runner AND r.fingerprint = :fingerprint AND i.expected_fingerprint = :fingerprint
  )
`;

function immediate(db, operation) {
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = operation();
    db.exec('COMMIT');
    return result;
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

// Internal composition only. Supply the writable handle already verified by the
// canonical queue opener, together with that queue's independently verified ID.
// Only authorized setup may write credential rows. Setup must assign a fresh
// version on key replacement or reactivation. Store construction enrolls nobody.
// Call consume only from the verifier, after it verifies an assertion.
export function createOwnerPasskeyStore({ verifiedDb: db, queueId, clock = Date.now } = {}) {
  if (!(db instanceof DatabaseSync) || !validId(queueId) || typeof clock !== 'function') {
    throw new TypeError('Expected a verified queue handle and identity');
  }

  immediate(db, () => {
    const identity = db.prepare('SELECT id FROM main.correction_queue_identity WHERE singleton = 1').get();
    if (identity?.id !== queueId) throw new Error('Runner queue identity mismatch');
    db.exec(schema);
  });

  const insert = db.prepare(`
    INSERT INTO main.owner_passkey_challenges (
      id, value, issuer, origin, rp_id, credential_id, credential_version,
      action, case_id, queue_id, runner, fingerprint, expires_at
    )
    SELECT :challengeId, :value, c.issuer, c.origin, c.rp_id, c.credential_id, c.version,
      :action, :caseId, :queueId, :runner, :fingerprint, :expiresAt
    FROM main.owner_passkey_credentials AS c
    WHERE ${credentialScope} AND c.active = 1 AND ${currentTarget}
  `);
  const find = db.prepare(`
    SELECT ch.value, ch.expires_at AS expiresAt, c.version, c.public_key AS publicKey, c.counter
    FROM main.owner_passkey_challenges AS ch
    JOIN main.owner_passkey_credentials AS c ON
      c.issuer = ch.issuer AND c.origin = ch.origin AND c.rp_id = ch.rp_id
      AND c.credential_id = ch.credential_id AND c.version = ch.credential_version
    WHERE ${credentialScope} AND c.active = 1
      AND ch.id = :challengeId AND ch.action = :action AND ch.case_id = :caseId
      AND ch.queue_id = :queueId AND ch.runner = :runner AND ch.fingerprint = :fingerprint
      AND ch.spent = :spent AND ch.expires_at > :now AND ${currentTarget}
  `);
  const spend = db.prepare('UPDATE main.owner_passkey_challenges SET spent = 1 WHERE id = ? AND spent = 0');
  const advance = db.prepare(`
    UPDATE main.owner_passkey_credentials AS c SET counter = :newCounter
    WHERE ${credentialScope} AND c.version = :version AND c.counter = :counter AND c.active = 1
  `);

  function binding(scope) {
    if (!scope) return;
    const { issuer, origin, rpID, credentialId, action, caseId, runner, fingerprint } = scope;
    if (scope.queueId !== queueId || typeof issuer !== 'string' || !issuer.trim() ||
        typeof origin !== 'string' || !origin || typeof rpID !== 'string' || !rpID ||
        typeof credentialId !== 'string' || !/^[A-Za-z0-9_-]+$/u.test(credentialId) ||
        (action !== 'approve' && action !== 'revoke') || !validId(caseId) ||
        !validId(runner) || !validCertificateFingerprint(fingerprint)) return;
    return { issuer, origin, rpID, credentialId, action, caseId, queueId, runner, fingerprint };
  }

  function selection(scope) {
    const target = binding(scope);
    if (target && validId(scope.challengeId)) return { ...target, challengeId: scope.challengeId };
  }

  function challenge(target, id, value, expiresAt) {
    const { issuer, action, caseId, queueId, runner, fingerprint, origin, rpID } = target;
    return { id, value, expiresAt, issuer, action, caseId, queueId, runner, fingerprint, origin, rpID };
  }

  function read(scope) {
    const selected = selection(scope);
    if (!selected) return;
    const now = clock();
    if (!isTime(now)) return;
    const row = find.get({ ...selected, now, spent: 0 });
    if (!row) return;
    const { value, expiresAt, version, publicKey, counter } = row;
    return {
      challenge: challenge(selected, selected.challengeId, value, expiresAt),
      credential: { id: selected.credentialId, version, publicKey, counter },
    };
  }

  function isConsumedChallengeCurrent(scope) {
    const selected = selection(scope);
    const now = clock();
    return Boolean(selected && isTime(now) && find.get({ ...selected, now, spent: 1 }));
  }

  function consume({ scope, expectedChallenge, expiresAt, credentialVersion, counter, newCounter } = {}) {
    const selected = selection(scope);
    if (!selected || !isTime(expiresAt) || !isCounter(counter) || !isCounter(newCounter) ||
        (newCounter <= counter && (counter !== 0 || newCounter !== 0))) return false;

    return immediate(db, () => {
      const now = clock();
      if (!isTime(now) || now >= expiresAt) return false;
      const row = find.get({ ...selected, now, spent: 0 });
      if (!row || row.value !== expectedChallenge || row.expiresAt !== expiresAt ||
          row.version !== credentialVersion || row.counter !== counter) return false;

      const { issuer, origin, rpID, credentialId, challengeId } = selected;
      if (spend.run(challengeId).changes !== 1 ||
          advance.run({ issuer, origin, rpID, credentialId, version: row.version, counter, newCounter }).changes !== 1) {
        throw new Error('Owner passkey state changed during consume');
      }
      // Keep the spent row so its ID and challenge value remain reserved.
      return true;
    });
  }

  // The private caller supplies a verified owner case and independent target
  // binding. A request's selectors alone are insufficient to call this method.
  function issueForVerifiedCase(scope, caseExpiresAt = Number.MAX_SAFE_INTEGER) {
    const target = binding(scope);
    if (!target || !isTime(caseExpiresAt)) return;
    return immediate(db, () => {
      const now = clock();
      if (!isTime(now) || now >= caseExpiresAt) return;
      const expiresAt = Math.min(now + ttlMs, caseExpiresAt);
      const id = randomUUID();
      const value = randomBytes(32).toString('base64url');
      if (insert.run({ ...target, challengeId: id, value, expiresAt }).changes !== 1) return;
      return challenge(target, id, value, expiresAt);
    });
  }

  return Object.freeze({ read, consume, issueForVerifiedCase, isConsumedChallengeCurrent });
}
