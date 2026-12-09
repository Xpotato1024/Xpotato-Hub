import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import {
  isOwnerBootstrapExchangeRequest,
  isOwnerBootstrapExchangeResult,
  isOwnerBootstrapFinishRequest,
  isOwnerBootstrapFinishResult,
} from '../../packages/hub-contracts/owner-bootstrap.mjs';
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

  const createFirstOwnerRegistration = config => firstOwnerRegistration(db, queueId, clock, config);
  return Object.freeze({
    read, consume, issueForVerifiedCase, isConsumedChallengeCurrent, createFirstOwnerRegistration,
  });
}

const registrationAlgorithms = [-7, -257];
const randomToken = () => randomBytes(32).toString('base64url');
const isToken = value => typeof value === 'string' && /^[A-Za-z0-9_-]{43}$/u.test(value);
const digest = value => createHash('sha256').update(value).digest('hex');

const disabledRegistration = Object.freeze({
  authorize: () => undefined,
  browser: Object.freeze({ exchange: () => undefined, finish: async () => undefined }),
});

function firstOwnerRegistration(db, queueId, clock, {
  issuer, origin, rpID, verifyRegistrationResponse, readVerifiedInstalledStartupSession,
} = {}) {
  const url = typeof origin === 'string' && URL.canParse(origin) ? new URL(origin) : null;
  if (typeof issuer !== 'string' || !issuer.trim() || url?.protocol !== 'https:' || url.origin !== origin ||
      typeof rpID !== 'string' || !/^[a-z0-9-]+(?:\.[a-z0-9-]+)*$/u.test(rpID) ||
      (url.hostname !== rpID && !url.hostname.endsWith('.' + rpID)) ||
      typeof verifyRegistrationResponse !== 'function' ||
      (readVerifiedInstalledStartupSession !== undefined && typeof readVerifiedInstalledStartupSession !== 'function')) {
    throw new TypeError('Expected trusted owner registration configuration');
  }
  if (readVerifiedInstalledStartupSession === undefined) return disabledRegistration;

  const initialized = immediate(db, () => {
    db.exec(`
    CREATE TABLE IF NOT EXISTS main.owner_passkey_registration_binding (
      singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
      queue_id TEXT NOT NULL, issuer TEXT NOT NULL, origin TEXT NOT NULL, rp_id TEXT NOT NULL,
      completed INTEGER NOT NULL DEFAULT 0 CHECK (completed IN (0, 1))
    ) STRICT;
    CREATE TABLE IF NOT EXISTS main.owner_passkey_registration_attempts (
      secret_digest TEXT PRIMARY KEY, expires_at INTEGER NOT NULL CHECK (expires_at >= 0),
      challenge_id TEXT UNIQUE, challenge_digest TEXT UNIQUE,
      CHECK ((challenge_id IS NULL) = (challenge_digest IS NULL))
    ) STRICT;
    `);
    if (db.prepare('SELECT 1 FROM main.owner_passkey_registration_attempts LIMIT 1 OFFSET 1').get()) {
      return false;
    }
    db.exec(`
      CREATE UNIQUE INDEX IF NOT EXISTS main.owner_passkey_registration_single_attempt
        ON owner_passkey_registration_attempts ((1))
    `);
    return true;
  });
  if (!initialized) return disabledRegistration;

  const scope = { queueId, issuer, origin, rpID };

  function currentStartupSession() {
    const session = readVerifiedInstalledStartupSession();
    if (typeof session?.id === 'string' && session.id && session.signal instanceof AbortSignal &&
        !session.signal.aborted) return session;
  }

  const sessionKey = session => digest(JSON.stringify([queueId, issuer, origin, rpID, session.id]));
  const scopedDigest = (key, purpose, value) => digest(JSON.stringify([key, purpose, value]));
  const verifiedQueueWithoutCredentials = `
    EXISTS (SELECT 1 FROM main.correction_queue_identity WHERE singleton = 1 AND id = :queueId)
    AND NOT EXISTS (SELECT 1 FROM main.owner_passkey_credentials)
  `;
  const firstOwnerAvailable = `
    ${verifiedQueueWithoutCredentials} AND EXISTS (
      SELECT 1 FROM main.owner_passkey_registration_binding
      WHERE singleton = 1 AND queue_id = :queueId AND issuer = :issuer
        AND origin = :origin AND rp_id = :rpID AND completed = 0
    )
  `;
  const pin = db.prepare(`
    INSERT INTO main.owner_passkey_registration_binding (singleton, queue_id, issuer, origin, rp_id)
    SELECT 1, :queueId, :issuer, :origin, :rpID WHERE ${verifiedQueueWithoutCredentials}
    ON CONFLICT (singleton) DO NOTHING
  `);
  const grant = db.prepare(`
    INSERT INTO main.owner_passkey_registration_attempts (secret_digest, expires_at)
    SELECT :secretDigest, :expiresAt WHERE ${firstOwnerAvailable}
    ON CONFLICT DO UPDATE SET
      secret_digest = excluded.secret_digest, expires_at = excluded.expires_at,
      challenge_id = NULL, challenge_digest = NULL
    WHERE substr(secret_digest, 1, length(:prefix)) = :prefix OR expires_at <= :now
  `);
  const redeem = db.prepare(`
    UPDATE main.owner_passkey_registration_attempts
    SET challenge_id = :challengeId, challenge_digest = :challengeDigest
    WHERE secret_digest = :secretDigest AND challenge_id IS NULL AND expires_at > :now
      AND ${firstOwnerAvailable}
    RETURNING expires_at AS expiresAt
  `);
  const pending = db.prepare(`
    SELECT challenge_digest AS challengeDigest, expires_at AS expiresAt
    FROM main.owner_passkey_registration_attempts
    WHERE challenge_id = :challengeId AND expires_at > :now AND ${firstOwnerAvailable}
  `);
  const complete = db.prepare(`
    UPDATE main.owner_passkey_registration_binding SET completed = 1 WHERE singleton = 1 AND completed = 0
  `);
  const clearAttempt = db.prepare(`
    DELETE FROM main.owner_passkey_registration_attempts WHERE challenge_id = ?
  `);
  const enroll = db.prepare(`
    INSERT INTO main.owner_passkey_credentials
      (issuer, origin, rp_id, credential_id, version, public_key, counter, active)
    VALUES (?, ?, ?, ?, ?, ?, ?, 1)
  `);

  // Only trusted launcher/admin code may call authorize after explicit consent.
  // Deliver the returned secret privately and expose only browser to the HTTPS ingress.
  function authorize() {
    return immediate(db, () => {
      const now = clock();
      const session = currentStartupSession();
      if (!session || !isTime(now) || !isTime(now + ttlMs)) return;
      const expiresAt = now + ttlMs;
      const secret = randomToken();
      const key = sessionKey(session);
      const prefix = `${key}:`;
      pin.run(scope);
      if (grant.run({
        ...scope, prefix, secretDigest: prefix + scopedDigest(key, 'grant', secret), expiresAt, now,
      }).changes === 1) {
        return { secret, expiresAt };
      }
    });
  }

  function exchange(secret) {
    if (!isOwnerBootstrapExchangeRequest({ secret })) return;
    return immediate(db, () => {
      const now = clock();
      const session = currentStartupSession();
      if (!session || !isTime(now)) return;
      const key = sessionKey(session);
      const challengeId = randomToken();
      const challenge = randomToken();
      const row = redeem.get({
        ...scope, secretDigest: `${key}:${scopedDigest(key, 'grant', secret)}`,
        challengeId: scopedDigest(key, 'challenge-id', challengeId),
        challengeDigest: scopedDigest(key, 'challenge', challenge), now,
      });
      if (!row) return;
      const result = {
        challengeId, expiresAt: row.expiresAt,
        publicKey: {
          challenge,
          rp: { id: rpID, name: 'Xpotato Hub' },
          user: { id: randomToken(), name: 'owner', displayName: 'Hub owner' },
          pubKeyCredParams: registrationAlgorithms.map(alg => ({ type: 'public-key', alg })),
          timeout: row.expiresAt - now,
          attestation: 'none',
          authenticatorSelection: { residentKey: 'required', requireResidentKey: true, userVerification: 'required' },
        },
      };
      if (!isOwnerBootstrapExchangeResult(result)) {
        throw new Error('Invalid first-owner registration exchange result');
      }
      return result;
    });
  }

  function readPending(challengeId) {
    const now = clock();
    if (isTime(now)) return pending.get({ ...scope, challengeId, now });
  }

  async function finish(request) {
    if (!isOwnerBootstrapFinishRequest(request)) return;
    const { challengeId, response } = request;
    const session = currentStartupSession();
    if (!session) return;
    const key = sessionKey(session);
    const storedChallengeId = scopedDigest(key, 'challenge-id', challengeId);
    const attempt = readPending(storedChallengeId);
    if (!attempt) return;
    let verification;
    try {
      verification = await verifyRegistrationResponse({
        response, expectedOrigin: origin, expectedRPID: rpID, expectedType: 'webauthn.create',
        expectedChallenge: value => isToken(value) &&
          scopedDigest(key, 'challenge', value) === attempt.challengeDigest,
        requireUserPresence: true, requireUserVerification: true,
        supportedAlgorithmIDs: [...registrationAlgorithms],
      });
    } catch {
      return;
    }

    const info = verification?.registrationInfo;
    const credential = info?.credential;
    const result = { credentialId: credential?.id };
    if (verification?.verified !== true || info?.origin !== origin || info.rpID !== rpID ||
        info.userVerified !== true || info.credentialType !== 'public-key' ||
        !isOwnerBootstrapFinishResult(result) || result.credentialId !== response.id ||
        !(credential.publicKey instanceof Uint8Array) ||
        credential.publicKey.length === 0 || !isCounter(credential.counter)) return;

    return immediate(db, () => {
      const current = readPending(storedChallengeId);
      if (currentStartupSession() !== session || !current ||
          current.challengeDigest !== attempt.challengeDigest || current.expiresAt !== attempt.expiresAt) return;
      if (complete.run().changes !== 1 ||
          enroll.run(issuer, origin, rpID, credential.id, randomUUID(), credential.publicKey, credential.counter).changes !== 1) {
        throw new Error('Owner passkey state changed during registration');
      }
      clearAttempt.run(storedChallengeId);
      return result;
    });
  }

  return Object.freeze({ authorize, browser: Object.freeze({ exchange, finish }) });
}
