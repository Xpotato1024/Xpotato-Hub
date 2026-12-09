import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { lstatSync, realpathSync } from 'node:fs';
import { isAbsolute, normalize } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { projectEnrollmentSnapshot } from '../../packages/hub-contracts/enrollment-snapshot.ts';
import { decideWorkClaim } from '../../packages/hub-contracts/work-claim.ts';
import { encodeResult, encodeWindowsProviderTarget, expectedAnswer, fail, PROFILE, RECONCILIATION_DISPOSITIONS,
  SCOPE, sumBrief, validCertificateFingerprint, validId } from './protocol.mjs';
import { openDatabase } from './sqlite.mjs';
import { createOwnerPasskeyStore } from './owner-passkey-store.mjs';
import { encodeReviewResult, REVIEW_PROFILE, REVIEW_SCOPE, validateSnapshot } from './document-review.mjs';
import { parseScheduleTiming, planScheduleOccurrence, SCHEDULE_BATCH_SIZE, SCHEDULE_GRACE_MS } from './schedule.mjs';
import { CORRECTION_PROFILE, correctionIsFresh, correctionRelease, encodeCorrectionResult, encodeGitResult,
  GIT_PROFILE, gitInput, gitScope, isReviewBridgeRelease } from './git-contract.mjs';
import { hostMemoryTask, isHostMemoryResult } from './host-memory-task.mjs';

const INVITE_TTL_MS = 10 * 60 * 1000;
const CODEX_LOGIN_INTENT_TTL_MS = 60_000;
const HOST_MEMORY_CAPABILITY_TTL_MS = 5 * 60 * 1000;
const digest = (token) => createHash('sha256').update(token).digest('hex');
const OPEN_TASK = 'result IS NULL AND reconciliation IS NULL AND expired_at_ms IS NULL';
const SCHEDULE_BRIEF = sumBrief('17, 25');
const SCHEDULE_COLUMNS = `schedule_id AS scheduleId, runner, first_due_ms AS firstDueMs,
  interval_ms AS intervalMs, next_due_ms AS nextDueMs, enabled`;
const {
  kind: HOST_MEMORY_KIND, planRevision: HOST_MEMORY_REVISION, wireProfile: HOST_MEMORY_PROFILE,
} = hostMemoryTask;
const isHostMemoryAssignment = (task) => task.brief === HOST_MEMORY_PROFILE;

const pinnedPeerIsCurrent = (fingerprint, identity, now) =>
  validCertificateFingerprint(fingerprint) && identity?.fingerprint === fingerprint &&
  [now, identity.validFrom, identity.validTo].every(Number.isSafeInteger) &&
  now >= identity.validFrom && now < identity.validTo;

const encodeHostMemoryResult = (value) => {
  if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
    const status = Object.getOwnPropertyDescriptor(value, 'status');
    if (status && Object.hasOwn(status, 'value') && status.value === 'worker-failed' &&
        Reflect.ownKeys(value).length === 1) {
      return JSON.stringify({ status: 'worker-failed' });
    }
  }
  if (!isHostMemoryResult(value)) fail(400, 'Invalid host memory result');
  return JSON.stringify({
    status: 'completed',
    collectedAtMs: value.collectedAtMs,
    totalBytes: value.totalBytes,
    freeBytes: value.freeBytes,
  });
};

export function openExistingCorrectionQueue(path, { readOnly = false, initialize = !readOnly } = {}) {
  if (!isAbsolute(path) || !lstatSync(path).isFile() || normalize(path) !== normalize(realpathSync.native(path))) {
    fail(503, 'Expected the canonical path of an existing Runner queue');
  }
  const probe = new DatabaseSync(path, { readOnly: true });
  let id;
  try {
    id = probe.prepare('SELECT id FROM correction_queue_identity WHERE singleton = 1').get()?.id;
  } finally {
    probe.close();
  }
  if (!id) fail(503, 'Runner queue identity is unavailable');
  const queue = openHub(path, Date.now, { existing: !initialize, readOnly });
  try {
    if (queue.correctionQueueId() !== id) fail(409, 'Runner queue changed');
    return queue;
  } catch (error) {
    queue.close();
    throw error;
  }
}

export function openHub(path, clock = Date.now, { existing = false, readOnly = false } = {}) {
  const db = openDatabase(path, existing ? 'PRAGMA trusted_schema = OFF;' : `
    CREATE TABLE IF NOT EXISTS invitations (
      runner TEXT PRIMARY KEY, digest TEXT UNIQUE NOT NULL, expires INTEGER NOT NULL,
      expected_fingerprint TEXT
    ) STRICT;
    CREATE TABLE IF NOT EXISTS runners (
      runner TEXT PRIMARY KEY REFERENCES invitations(runner),
      fingerprint TEXT UNIQUE NOT NULL, cert_until INTEGER NOT NULL,
      state TEXT NOT NULL CHECK (state IN ('pending', 'active', 'revoked')),
      windows_provider_target TEXT
    ) STRICT;
    CREATE TABLE IF NOT EXISTS codex_login_intents (
      runner TEXT PRIMARY KEY REFERENCES runners(runner),
      binding TEXT NOT NULL, expires INTEGER NOT NULL
    ) STRICT;
    CREATE TABLE IF NOT EXISTS tasks (
      work_id TEXT PRIMARY KEY, runner TEXT NOT NULL REFERENCES runners(runner),
      brief TEXT NOT NULL, attempt_id TEXT NOT NULL UNIQUE,
      claim_receipt TEXT, started_at INTEGER, result TEXT, completed_at INTEGER
    ) STRICT;
    CREATE TABLE IF NOT EXISTS document_review_grants (
      runner TEXT PRIMARY KEY REFERENCES runners(runner)
    ) STRICT;
    CREATE TABLE IF NOT EXISTS document_review_inputs (
      work_id TEXT PRIMARY KEY REFERENCES tasks(work_id), snapshot TEXT NOT NULL
    ) STRICT;
    CREATE TABLE IF NOT EXISTS git_preflight_grants (
      runner TEXT NOT NULL REFERENCES runners(runner), repo_id TEXT NOT NULL,
      PRIMARY KEY (runner, repo_id)
    ) STRICT;
    CREATE TABLE IF NOT EXISTS git_preflight_inputs (
      work_id TEXT PRIMARY KEY REFERENCES tasks(work_id), repo_id TEXT NOT NULL, expected_sha TEXT NOT NULL
    ) STRICT;
    CREATE TABLE IF NOT EXISTS correction_releases (
      work_id TEXT PRIMARY KEY REFERENCES tasks(work_id),
      review_attempt_id TEXT UNIQUE NOT NULL,
      expires_at_ms INTEGER NOT NULL,
      release TEXT NOT NULL
    ) STRICT;
    CREATE TABLE IF NOT EXISTS correction_queue_identity (
      singleton INTEGER PRIMARY KEY CHECK (singleton = 1), id TEXT NOT NULL
    ) STRICT;
    CREATE TABLE IF NOT EXISTS correction_bridge_ready (
      work_id TEXT PRIMARY KEY REFERENCES correction_releases(work_id)
    ) STRICT;
    CREATE TABLE IF NOT EXISTS runner_schedules (
      schedule_id TEXT PRIMARY KEY, runner TEXT NOT NULL REFERENCES runners(runner),
      first_due_ms INTEGER NOT NULL, interval_ms INTEGER NOT NULL, next_due_ms INTEGER NOT NULL,
      enabled INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1))
    ) STRICT;
    CREATE INDEX IF NOT EXISTS runner_schedules_due ON runner_schedules(next_due_ms, schedule_id) WHERE enabled = 1;
    CREATE TABLE IF NOT EXISTS runner_schedule_plans (
      schedule_id TEXT PRIMARY KEY REFERENCES runner_schedules(schedule_id),
      kind TEXT NOT NULL CHECK (kind = '${HOST_MEMORY_KIND}'),
      plan_revision INTEGER NOT NULL CHECK (plan_revision = ${HOST_MEMORY_REVISION})
    ) STRICT;
    CREATE TABLE IF NOT EXISTS runner_host_memory_capabilities (
      runner TEXT PRIMARY KEY REFERENCES runners(runner),
      fingerprint TEXT NOT NULL, expires_at_ms INTEGER NOT NULL
    ) STRICT;
    CREATE TABLE IF NOT EXISTS runner_schedule_occurrences (
      schedule_id TEXT NOT NULL REFERENCES runner_schedules(schedule_id), due_ms INTEGER NOT NULL,
      first_due_ms INTEGER NOT NULL, earlier_skipped INTEGER NOT NULL, decided_at_ms INTEGER NOT NULL,
      latest_start_ms INTEGER NOT NULL,
      status TEXT NOT NULL CHECK (status IN ('assigned', 'skipped-busy', 'skipped-late', 'skipped-runner-unavailable')),
      work_id TEXT UNIQUE REFERENCES tasks(work_id),
      CHECK ((status = 'assigned') = (work_id IS NOT NULL)),
      PRIMARY KEY (schedule_id, due_ms)
    ) STRICT;
  `, { readOnly, busyTimeout: existing ? 250 : 5000 });
  const get = (sql, ...args) => db.prepare(sql).get(...args);
  const run = (sql, ...args) => db.prepare(sql).run(...args);
  const all = (sql, ...args) => db.prepare(sql).all(...args);
  const tx = (operation, readOnly = false) => {
    db.exec(readOnly ? 'BEGIN' : 'BEGIN IMMEDIATE');
    try {
      const result = operation(clock());
      db.exec('COMMIT');
      return result;
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  };
  const hasTaskColumn = (name) => get("SELECT name FROM pragma_table_info('tasks') WHERE name = ?", name);
  const hasDeadline = () => get("SELECT name FROM pragma_table_info('runner_schedule_occurrences') WHERE name = 'latest_start_ms'");
  const hasProviderTarget = () => get("SELECT name FROM pragma_table_info('runners') WHERE name = 'windows_provider_target'");
  const hasInvitationFingerprint = () =>
    get("SELECT name FROM pragma_table_info('invitations') WHERE name = 'expected_fingerprint'");
  try {
    if (!existing) run('INSERT OR IGNORE INTO correction_queue_identity VALUES (1, ?)', randomUUID());
    if (!hasTaskColumn('reconciliation') || !hasTaskColumn('expired_at_ms') || !hasDeadline() ||
        (!existing && (!hasProviderTarget() || !hasInvitationFingerprint()))) {
      if (existing) fail(503, 'Runner schedule schema is unavailable');
      tx(() => {
        const needsReconciliation = !hasTaskColumn('reconciliation');
        const needsExpiry = !hasTaskColumn('expired_at_ms');
        if (needsReconciliation) db.exec('ALTER TABLE tasks ADD COLUMN reconciliation TEXT');
        if (needsExpiry) db.exec('ALTER TABLE tasks ADD COLUMN expired_at_ms INTEGER');
        if (needsReconciliation || needsExpiry) {
          db.exec(`
            DROP INDEX IF EXISTS one_open_task_per_runner;
            CREATE UNIQUE INDEX one_open_task_per_runner ON tasks(runner) WHERE ${OPEN_TASK};
          `);
        }
        if (!hasDeadline()) {
          db.exec('ALTER TABLE runner_schedule_occurrences ADD COLUMN latest_start_ms INTEGER');
          run('UPDATE runner_schedule_occurrences SET latest_start_ms = due_ms + ?', SCHEDULE_GRACE_MS);
        }
        if (!hasProviderTarget()) db.exec('ALTER TABLE runners ADD COLUMN windows_provider_target TEXT');
        if (!hasInvitationFingerprint()) db.exec('ALTER TABLE invitations ADD COLUMN expected_fingerprint TEXT');
      });
    }
  } catch (error) {
    db.close();
    throw error;
  }
  const hasHostMemorySchema = !existing || get(`SELECT COUNT(*) AS count FROM sqlite_schema
    WHERE type = 'table' AND name IN ('runner_schedule_plans', 'runner_host_memory_capabilities')`).count === 2;

  const byRunner = (runner) => get('SELECT * FROM runners JOIN invitations USING (runner) WHERE runner = ?', runner);
  const enrollmentSnapshot = (row, runner, fingerprint, targetBinding, now) => projectEnrollmentSnapshot({
    runnerId: row.runner, fingerprint: row.fingerprint, state: row.state,
    certificateExpiresAt: row.cert_until, invitationExpiresAt: row.expires,
    targetBinding: row.windows_provider_target,
  }, { runnerId: runner, fingerprint, targetBinding }, now);
  const readEnrollmentSnapshot = (runner, fingerprint, selector, includePending = true) => {
    let targetBinding;
    if (selector !== undefined) {
      if (!selector || selector.runnerId !== runner) return null;
      targetBinding = encodeWindowsProviderTarget(fingerprint, selector.endpointId, selector.profileId);
      if (targetBinding === null) return null;
    }
    const row = byRunner(runner);
    if (!row || (!includePending && row.state === 'pending')) return null;
    return enrollmentSnapshot(row, runner, fingerprint, targetBinding, row.state === 'revoked' ? undefined : clock());
  };
  const runnerAvailable = (runner, now) => {
    const row = byRunner(runner);
    return row?.state === 'active' && now < row.cert_until;
  };
  const hostMemoryAvailable = (row, now) => hasHostMemorySchema &&
    row?.state === 'active' && now < row.cert_until && Boolean(get(`
      SELECT 1 FROM runner_host_memory_capabilities
      WHERE runner = ? AND fingerprint = ? AND expires_at_ms > ?
    `, row.runner, row.fingerprint, now));
  const hostMemoryPeerAvailable = (row, identity, now) =>
    pinnedPeerIsCurrent(row.fingerprint, identity, now) && hostMemoryAvailable(row, now);

  const openTask = (runner) => get(`SELECT * FROM tasks WHERE runner = ? AND ${OPEN_TASK}`, runner);
  const expireUnstarted = (now, scope = '1', ...args) => run(`
    UPDATE tasks SET expired_at_ms = ?
    WHERE ${OPEN_TASK} AND started_at IS NULL AND ${scope}
      AND ((SELECT latest_start_ms FROM runner_schedule_occurrences WHERE work_id = tasks.work_id) < ?
        OR (SELECT expires_at_ms FROM correction_releases WHERE work_id = tasks.work_id) <= ?)
  `, now, ...args, now, now).changes;
  const insertAssignment = (runner, workId, brief) => {
    run('INSERT INTO tasks (work_id, runner, brief, attempt_id) VALUES (?, ?, ?, ?)', workId, runner, brief, randomUUID());
  };
  const schedulePlan = (scheduleId) => hasHostMemorySchema ? get(`
    SELECT kind, plan_revision AS planRevision FROM runner_schedule_plans WHERE schedule_id = ?
  `, scheduleId) : undefined;
  const schedulePlanFields = (scheduleId) => {
    const plan = schedulePlan(scheduleId);
    return plan ? { plan: { ...plan } } : {};
  };
  const scheduleView = (row) => {
    const fields = schedulePlanFields(row.scheduleId);
    return { ...row, enabled: Boolean(row.enabled), profile: fields.plan ? HOST_MEMORY_PROFILE : PROFILE, ...fields };
  };
  const findSchedule = (scheduleId) => get(`SELECT ${SCHEDULE_COLUMNS} FROM runner_schedules WHERE schedule_id = ?`, scheduleId);
  const requireSchedule = (scheduleId) => {
    if (!validId(scheduleId)) fail(400, 'Invalid schedule ID');
    const row = findSchedule(scheduleId);
    if (!row) fail(404, 'Schedule not found');
    return row;
  };
  const reviewApproved = (runner) => Boolean(get('SELECT runner FROM document_review_grants WHERE runner = ?', runner));
  const gitApproved = (runner, repoId) => Boolean(get(
    'SELECT 1 FROM git_preflight_grants WHERE runner = ? AND repo_id = ?', runner, repoId,
  ));
  const view = ({ runner, fingerprint, state }) => ({
    runner, fingerprint, state, profile: PROFILE, scope: SCOPE,
    ...(state === 'active' && reviewApproved(runner) ? { review: { profile: REVIEW_PROFILE, scope: REVIEW_SCOPE } } : {}),
  });
  const authorized = (identity, now, active = true) => {
    const row = get('SELECT * FROM runners JOIN invitations USING (runner) WHERE fingerprint = ?', identity.fingerprint);
    if (!row || row.state === 'revoked' || now < identity.validFrom || now >= row.cert_until
      || (row.state === 'pending' && now >= row.expires) || (active && row.state !== 'active')) {
      fail(403, 'Runner is not authorized');
    }
    return row;
  };
  const owned = (workId, attemptId, runner) => {
    const task = get('SELECT * FROM tasks WHERE work_id = ? AND attempt_id = ? AND runner = ?', workId, attemptId, runner);
    if (!task) fail(404, 'Assignment not found');
    return task;
  };
  const snapshotFor = (task) => {
    if (task.brief !== REVIEW_PROFILE) return null;
    const row = get('SELECT snapshot FROM document_review_inputs WHERE work_id = ?', task.work_id);
    if (!row) fail(500, 'Review snapshot missing');
    return validateSnapshot(JSON.parse(row.snapshot));
  };
  const gitFor = (task) => {
    if (task.brief !== GIT_PROFILE) return null;
    const row = get('SELECT repo_id, expected_sha FROM git_preflight_inputs WHERE work_id = ?', task.work_id);
    if (!row) fail(500, 'Git preflight input missing');
    return gitInput(row.repo_id, row.expected_sha);
  };
  const correctionFor = (task) => {
    if (task.brief !== CORRECTION_PROFILE) return null;
    const row = get('SELECT release FROM correction_releases WHERE work_id = ?', task.work_id);
    if (!row) fail(500, 'Correction release missing');
    return correctionRelease(JSON.parse(row.release));
  };
  const correctionApproved = (row, release) => row.runner === release.runner && row.fingerprint === release.fingerprint
    && gitApproved(row.runner, release.repoId);
  const findBridgeAssignment = (workId, release) => {
    const task = get('SELECT * FROM tasks WHERE work_id = ?', workId);
    if (!task) return null;
    if (task.runner !== release.runner || JSON.stringify(correctionFor(task)) !== JSON.stringify(release)) {
      fail(409, 'Correction assignment conflicts with the review bridge');
    }
    return task;
  };
  const bridgeRelease = (workId, value) => {
    const release = correctionRelease(value);
    if (!isReviewBridgeRelease(release) || workId !== release.attemptId.slice('correction:'.length)) {
      fail(400, 'Invalid review bridge assignment');
    }
    return release;
  };
  const bridgeReady = workId => Boolean(get('SELECT 1 FROM correction_bridge_ready WHERE work_id = ?', workId));
  const assignment = (task, snapshot, git, release, includeText = true) => ({
    workId: task.work_id, attemptId: task.attempt_id,
    profile: release ? CORRECTION_PROFILE : git ? GIT_PROFILE : snapshot ? REVIEW_PROFILE
      : isHostMemoryAssignment(task) ? HOST_MEMORY_PROFILE : PROFILE,
    scope: release ? gitScope(release.repoId) : git ? gitScope(git.repoId) : snapshot ? REVIEW_SCOPE : SCOPE,
    ...(release ? { release } : git ? { expectedSha: git.expectedSha } : snapshot ? { snapshot: includeText ? snapshot : {
      version: snapshot.version, bytes: snapshot.bytes, sha256: snapshot.sha256,
    } } : { brief: task.brief }),
    receipt: JSON.parse(task.claim_receipt), startedAt: task.started_at,
  });

  function dispatch(runner, workId, brief, { snapshot, git } = {}) {
    if (!validId(workId)) fail(400, 'Invalid work ID');
    return tx((now) => {
      if (!runnerAvailable(runner, now)) fail(403, 'Runner is not active');
      if (snapshot && !reviewApproved(runner)) fail(403, 'Runner is not approved for document review');
      if (git && !gitApproved(runner, git.repoId)) fail(403, 'Runner is not approved for this repository');
      const prior = get('SELECT * FROM tasks WHERE work_id = ?', workId);
      if (prior) {
        if (prior.runner !== runner || prior.brief !== brief || (snapshot && snapshotFor(prior).text !== snapshot.text)) {
          fail(409, 'Work ID already used');
        }
        if (git) {
          const input = gitFor(prior);
          if (input.repoId !== git.repoId || input.expectedSha !== git.expectedSha) fail(409, 'Work ID already used');
        }
        return { workId, runner };
      }
      expireUnstarted(now, 'runner = ?', runner);
      if (openTask(runner)) fail(409, 'Runner already has an open assignment');
      insertAssignment(runner, workId, brief);
      if (snapshot) run('INSERT INTO document_review_inputs VALUES (?, ?)', workId, JSON.stringify(snapshot));
      if (git) run('INSERT INTO git_preflight_inputs VALUES (?, ?, ?)', workId, git.repoId, git.expectedSha);
      return { workId, runner };
    });
  }

  const setEnrollmentState = (runner, state) => run('UPDATE runners SET state = ? WHERE runner = ?', state, runner);
  const queueId = () => get('SELECT id FROM correction_queue_identity WHERE singleton = 1').id;

  // The trusted ingress installs a synchronous verifier. It reauthenticates
  // the owner for this action and reads the current independent device record.
  // Its proof binds queueId, runner and fingerprint, with an expiresAt in ms.
  // Include the existing encoded targetBinding when the device has one.
  // Approval also needs peer identity from trusted TLS or from the independently
  // verified public certificate pinned to the authenticated join.
  function createOwnerEnrollmentService(verifyOwnerBinding) {
    const decide = (action, ownerContext, runner, fingerprint) => {
      if (!validId(runner) || !validCertificateFingerprint(fingerprint)) fail(400, 'Invalid enrollment binding');
      if (typeof verifyOwnerBinding !== 'function') fail(403, 'Owner enrollment authorization unavailable');
      return tx((startedAt) => {
        const id = queueId();
        let proof;
        try {
          proof = verifyOwnerBinding(ownerContext, Object.freeze({ action, queueId: id, runner, fingerprint }), startedAt);
        } catch {
          fail(403, 'Owner enrollment authorization unavailable');
        }
        const now = clock();
        if (!proof || !id || proof.queueId !== id || proof.runner !== runner || proof.fingerprint !== fingerprint ||
            !Number.isSafeInteger(now) || now < 0 || !Number.isSafeInteger(proof.expiresAt) || now >= proof.expiresAt) {
          fail(403, 'Owner enrollment authorization unavailable');
        }
        const row = byRunner(runner);
        if (row?.expected_fingerprint !== fingerprint || row.fingerprint !== fingerprint ||
            (row.windows_provider_target ?? null) !== (proof.targetBinding ?? null)) {
          fail(409, 'Enrollment binding rejected');
        }
        if (action === 'approve') {
          if (!pinnedPeerIsCurrent(fingerprint, proof.peer, now)) fail(403, 'Enrollment peer proof unavailable');
          if (enrollmentSnapshot(row, runner, fingerprint, undefined, now)?.state !== 'pending') {
            fail(409, 'Approval rejected');
          }
        }
        // Revocation also works for offline or expired peers with current owner proof.
        // A verified repeat returns the terminal state without writing again.
        if (row.state === 'revoked') return { runner, state: 'revoked' };
        const state = action === 'approve' ? 'active' : 'revoked';
        setEnrollmentState(runner, state);
        return { runner, state };
      });
    };
    return Object.freeze({
      approve: (ownerContext, runner, fingerprint) => decide('approve', ownerContext, runner, fingerprint),
      revoke: (ownerContext, runner, fingerprint) => decide('revoke', ownerContext, runner, fingerprint),
    });
  }

  return {
    close: () => db.close(),
    createOwnerEnrollmentService,
    openOwnerPasskeyStore() {
      if (readOnly) fail(503, 'Owner enrollment requires a writable Runner queue');
      const id = queueId();
      const store = createOwnerPasskeyStore({ verifiedDb: db, queueId: id, clock });
      return Object.freeze({ queueId: id, store, clock });
    },
    // The caller supplies the fingerprint from the verified owner installation handoff.
    invite(runner, expectedFingerprint) {
      if (!validId(runner)) fail(400, 'Invalid Runner name');
      const fingerprint = typeof expectedFingerprint === 'string'
        ? expectedFingerprint.replace(/[a-f]/gu, digit => digit.toUpperCase()) : expectedFingerprint;
      if (fingerprint !== undefined && !validCertificateFingerprint(fingerprint)) {
        fail(400, 'Invalid invitation certificate fingerprint');
      }
      return tx((now) => {
        if (get('SELECT runner FROM invitations WHERE runner = ?', runner)) fail(409, 'Runner name already reserved');
        const token = randomBytes(32).toString('base64url');
        const expiresAt = now + INVITE_TTL_MS;
        if (fingerprint === undefined) {
          run('INSERT INTO invitations (runner, digest, expires) VALUES (?, ?, ?)', runner, digest(token), expiresAt);
        } else {
          if (existing && !hasInvitationFingerprint()) fail(503, 'Runner invitation binding schema is unavailable');
          run('INSERT INTO invitations (runner, digest, expires, expected_fingerprint) VALUES (?, ?, ?, ?)',
            runner, digest(token), expiresAt, fingerprint);
        }
        return { runner, token, expiresAt, profile: PROFILE, scope: SCOPE };
      });
    },
    join(identity, token) {
      if (typeof token !== 'string' || !/^[A-Za-z0-9_-]{43}$/u.test(token)) fail(403, 'Invitation rejected');
      return tx((now) => {
        const invite = get('SELECT * FROM invitations WHERE digest = ?', digest(token));
        if (!invite) fail(403, 'Invitation rejected');
        // The join caller supplies the authenticated TLS peer identity.
        const pin = invite.expected_fingerprint;
        if (pin !== undefined && pin !== null) {
          if (!pinnedPeerIsCurrent(pin, identity, now)) fail(403, 'Invitation rejected');
        } else if (now < identity.validFrom || now >= identity.validTo) {
          fail(403, 'Invitation rejected');
        }
        const existing = byRunner(invite.runner);
        if (existing) {
          if (existing.fingerprint !== identity.fingerprint) fail(403, 'Invitation rejected');
          return view(authorized(identity, now, false));
        }
        if (now >= invite.expires || get('SELECT runner FROM runners WHERE fingerprint = ?', identity.fingerprint)) {
          fail(403, 'Invitation rejected');
        }
        run("INSERT INTO runners (runner, fingerprint, cert_until, state) VALUES (?, ?, ?, 'pending')",
          invite.runner, identity.fingerprint, identity.validTo);
        return view(byRunner(invite.runner));
      });
    },
    approve(runner, fingerprint) {
      return tx((now) => {
        const row = byRunner(runner);
        if (!row || (row.expected_fingerprint ?? null) !== null
          || row.fingerprint !== fingerprint || row.state !== 'pending'
          || now >= row.expires || now >= row.cert_until) fail(409, 'Approval rejected');
        setEnrollmentState(runner, 'active');
        return view(byRunner(runner));
      });
    },
    bindWindowsProviderTarget(runner, fingerprint, endpointId, profileId) {
      const binding = encodeWindowsProviderTarget(fingerprint, endpointId, profileId);
      if (!validId(runner) || binding === null) fail(400, 'Invalid Windows provider target identifiers');
      return tx((now) => {
        const row = byRunner(runner);
        if (row?.state !== 'active' || row.fingerprint !== fingerprint ||
            !Number.isSafeInteger(now) || now < 0 || !Number.isSafeInteger(row.cert_until) || now >= row.cert_until) {
          fail(409, 'Windows provider target requires an active matching Runner enrollment');
        }
        if (row.windows_provider_target === null) {
          run('UPDATE runners SET windows_provider_target = ? WHERE runner = ?', binding, runner);
        } else if (row.windows_provider_target !== binding) {
          fail(409, 'Runner already has a different Windows provider target');
        }
        return { runnerId: runner, endpointId, profileId, certificateFingerprint: row.fingerprint };
      });
    },
    approveReview(runner, fingerprint) {
      return tx((now) => {
        const row = byRunner(runner);
        if (row?.state !== 'active' || row.fingerprint !== fingerprint || now >= row.cert_until) {
          fail(409, 'Document review approval rejected');
        }
        run('INSERT OR IGNORE INTO document_review_grants VALUES (?)', runner);
        return view(row);
      });
    },
    approveGit(runner, fingerprint, repoId) {
      if (!validId(runner) || !validId(repoId)) fail(400, 'Invalid Runner or repository ID');
      return tx((now) => {
        const row = byRunner(runner);
        if (!runnerAvailable(runner, now) || row.fingerprint !== fingerprint) fail(409, 'Git preflight approval rejected');
        run('INSERT OR IGNORE INTO git_preflight_grants VALUES (?, ?)', runner, repoId);
        return { runner, profile: GIT_PROFILE, scope: gitScope(repoId) };
      });
    },
    revoke(runner) {
      return tx(() => {
        if (!byRunner(runner)) fail(404, 'Runner not found');
        setEnrollmentState(runner, 'revoked');
        return view(byRunner(runner));
      });
    },
    status(identity) {
      return view(authorized(identity, clock(), false));
    },
    // Called by trusted ingress after explicit support is reported by the authenticated peer.
    setHostMemoryCapability(identity) {
      return tx((now) => {
        const row = authorized(identity, now);
        if (!pinnedPeerIsCurrent(row.fingerprint, identity, now)) fail(403, 'Runner is not authorized');
        if (readOnly || !hasHostMemorySchema) fail(503, 'Host memory capability requires an initialized writable queue');
        const expiresAt = Math.min(now + HOST_MEMORY_CAPABILITY_TTL_MS, row.cert_until, identity.validTo);
        run(`INSERT INTO runner_host_memory_capabilities (runner, fingerprint, expires_at_ms)
          VALUES (?, ?, ?)
          ON CONFLICT(runner) DO UPDATE SET
            fingerprint = excluded.fingerprint, expires_at_ms = excluded.expires_at_ms`,
        row.runner, row.fingerprint, expiresAt);
        return { runner: row.runner, profile: HOST_MEMORY_PROFILE, expiresAt };
      });
    },
    readWindowsProviderEnrollmentSnapshot(runner, fingerprint, selector) {
      return readEnrollmentSnapshot(runner, fingerprint, selector);
    },
    readWindowsProviderEnrollmentForDisplay(runner, fingerprint, selector) {
      if (!selector) return null;
      return readEnrollmentSnapshot(runner, fingerprint, selector, false)?.state ?? null;
    },
    isWindowsProviderRegistered(identity, runner, selector) {
      const now = clock();
      const row = authorized(identity, now);
      if (row.runner !== runner || now >= identity.validTo) fail(403, 'Runner is not authorized');
      const binding = encodeWindowsProviderTarget(identity.fingerprint, selector?.endpointId, selector?.profileId);
      return selector?.runnerId === runner && binding !== null && row.windows_provider_target === binding;
    },
    issueCodexLoginIntent(target, ownerDeadline) {
      const { runnerId, certificateFingerprint, endpointId, profileId } = target;
      const binding = encodeWindowsProviderTarget(certificateFingerprint, endpointId, profileId);
      return tx(now => {
        const row = byRunner(runnerId);
        if (!binding || row?.state !== 'active' || row.fingerprint !== certificateFingerprint ||
            row.windows_provider_target !== binding || now >= row.cert_until ||
            !Number.isSafeInteger(ownerDeadline) || now >= ownerDeadline) return false;
        const expires = Math.min(now + CODEX_LOGIN_INTENT_TTL_MS, row.cert_until, ownerDeadline);
        return run(`INSERT INTO codex_login_intents (runner, binding, expires) VALUES (?, ?, ?)
          ON CONFLICT(runner) DO UPDATE SET binding = excluded.binding, expires = excluded.expires
          WHERE codex_login_intents.expires <= ?`, runnerId, binding, expires, now).changes === 1;
      });
    },
    claimCodexLoginIntent(identity, target) {
      return tx(now => {
        const row = authorized(identity, now);
        const { runnerId, certificateFingerprint, endpointId, profileId } = target;
        const binding = encodeWindowsProviderTarget(certificateFingerprint, endpointId, profileId);
        if (row.runner !== runnerId || identity.fingerprint !== certificateFingerprint || now >= identity.validTo ||
            !binding || row.windows_provider_target !== binding) return false;
        return run('DELETE FROM codex_login_intents WHERE runner = ? AND binding = ? AND expires > ?',
          runnerId, binding, now).changes === 1;
      });
    },
    dispatch(runner, workId, brief) {
      expectedAnswer(brief);
      return dispatch(runner, workId, brief);
    },
    dispatchReview(runner, workId, snapshot) {
      return dispatch(runner, workId, REVIEW_PROFILE, { snapshot: validateSnapshot(snapshot) });
    },
    dispatchGit(runner, workId, repoId, expectedSha) {
      return dispatch(runner, workId, GIT_PROFILE, { git: gitInput(repoId, expectedSha) });
    },
    correctionQueueId: queueId,
    releaseCorrection(workId, value, fresh) {
      if (!validId(workId)) fail(400, 'Invalid work ID');
      const bridged = isReviewBridgeRelease(value);
      const release = bridged ? bridgeRelease(workId, value) : correctionRelease(value);
      return tx((now) => {
        const original = bridged && findBridgeAssignment(workId, release);
        if (original) return { workId, attemptId: original.attempt_id, runner: release.runner };
        const row = byRunner(release.runner);
        if (!runnerAvailable(release.runner, now) || !correctionApproved(row, release)) {
          fail(403, 'Correction Runner or repository is not approved');
        }
        if (!correctionIsFresh(release, now) || (bridged && (typeof fresh !== 'function' || !fresh(now)))) {
          fail(409, 'Correction release is not fresh');
        }
        if (get('SELECT 1 FROM tasks WHERE work_id = ?', workId) ||
          get('SELECT 1 FROM correction_releases WHERE review_attempt_id = ?', release.attemptId)) {
          fail(409, 'Correction already released');
        }
        expireUnstarted(now, 'runner = ?', release.runner);
        if (openTask(release.runner)) fail(409, 'Runner already has an open assignment');
        insertAssignment(release.runner, workId, CORRECTION_PROFILE);
        run('INSERT INTO correction_releases VALUES (?, ?, ?, ?)', workId, release.attemptId, release.expiresAt,
          JSON.stringify(release));
        return { workId, runner: release.runner,
          ...(bridged ? { attemptId: findBridgeAssignment(workId, release).attempt_id } : {}) };
      });
    },
    withCorrectionBridge(workId, value, consume) {
      const release = bridgeRelease(workId, value);
      // Hold the Runner write lock through receipt promotion in the review ledger.
      return tx((now) => {
        const task = findBridgeAssignment(workId, release);
        if (!task) return consume(null);
        const row = byRunner(release.runner);
        return consume({ workId, attemptId: task.attempt_id, runner: task.runner,
          approved: runnerAvailable(release.runner, now) && correctionApproved(row, release),
          startedAt: task.started_at, completedAt: task.completed_at, result: JSON.parse(task.result),
          retired: task.reconciliation !== null || task.expired_at_ms !== null ||
            (task.started_at === null && !correctionIsFresh(release, now)) });
      });
    },
    activateCorrectionBridge(workId, value, attemptId) {
      const release = bridgeRelease(workId, value);
      return tx(() => {
        const task = findBridgeAssignment(workId, release);
        if (!task || task.attempt_id !== attemptId) fail(409, 'Review bridge assignment changed');
        run('INSERT OR IGNORE INTO correction_bridge_ready VALUES (?)', workId);
      });
    },
    createSchedule(scheduleId, runner, firstUtc, intervalSeconds, plan) {
      if (![scheduleId, runner].every(validId)) fail(400, 'Invalid schedule or Runner ID');
      if (plan !== undefined && (!plan || typeof plan !== 'object' || Array.isArray(plan) ||
        Object.keys(plan).length !== 2 || !Object.hasOwn(plan, 'kind') || !Object.hasOwn(plan, 'planRevision') ||
        plan.kind !== HOST_MEMORY_KIND || plan.planRevision !== HOST_MEMORY_REVISION)) {
        fail(400, 'Invalid schedule plan');
      }
      const { firstDueMs, intervalMs } = parseScheduleTiming(firstUtc, intervalSeconds);
      return tx((now) => {
        const prior = findSchedule(scheduleId);
        if (prior && (prior.runner !== runner || prior.firstDueMs !== firstDueMs || prior.intervalMs !== intervalMs ||
            Boolean(schedulePlan(scheduleId)) !== (plan !== undefined))) {
          fail(409, 'Schedule ID already used');
        }
        if (!runnerAvailable(runner, now)) fail(403, 'Runner is not active');
        if (plan !== undefined && !hostMemoryAvailable(byRunner(runner), now)) {
          fail(403, 'Runner does not support host memory assignments');
        }
        if (prior) return scheduleView(prior);
        run(`INSERT INTO runner_schedules (schedule_id, runner, first_due_ms, interval_ms, next_due_ms)
          VALUES (?, ?, ?, ?, ?)`, scheduleId, runner, firstDueMs, intervalMs, firstDueMs);
        if (plan !== undefined) {
          run('INSERT INTO runner_schedule_plans (schedule_id, kind, plan_revision) VALUES (?, ?, ?)',
            scheduleId, HOST_MEMORY_KIND, HOST_MEMORY_REVISION);
        }
        return scheduleView(findSchedule(scheduleId));
      });
    },
    listSchedules(scheduleId) {
      if (scheduleId === undefined) {
        return tx(() => all(`SELECT ${SCHEDULE_COLUMNS} FROM runner_schedules ORDER BY schedule_id`).map(scheduleView), true);
      }
      return tx(() => ({
        schedule: scheduleView(requireSchedule(scheduleId)),
        occurrences: all(`SELECT schedule_id AS scheduleId, due_ms AS dueMs, first_due_ms AS firstDueMs,
          earlier_skipped AS earlierSkipped, decided_at_ms AS decidedAtMs, latest_start_ms AS latestStartMs,
          CASE WHEN expired_at_ms IS NULL THEN status ELSE 'expired-unstarted' END AS status,
          o.work_id AS workId, expired_at_ms AS expiredAtMs
          FROM runner_schedule_occurrences o LEFT JOIN tasks ON tasks.work_id = o.work_id
          WHERE schedule_id = ? ORDER BY due_ms DESC LIMIT 50`, scheduleId).map((row) => ({ ...row })),
      }), true);
    },
    scheduleOverview() {
      return tx((now) => {
        const runners = all("SELECT runner FROM runners WHERE state = 'active' AND cert_until > ? ORDER BY runner", now)
          .map(({ runner }) => runner).filter(validId);
        const schedules = all(`
          SELECT s.schedule_id AS scheduleId, s.runner, s.interval_ms AS intervalMs,
            s.next_due_ms AS nextDueMs, s.enabled, o.due_ms AS latestDueMs, o.work_id AS latestWorkId,
            CASE WHEN t.completed_at IS NOT NULL THEN 'result-recorded'
              WHEN t.reconciliation IS NOT NULL THEN 'reconciled'
              WHEN t.expired_at_ms IS NOT NULL THEN 'expired-unstarted'
              WHEN t.started_at IS NOT NULL THEN 'start-authorized'
              ELSE o.status END AS latestStatus,
            finished.due_ms AS resultDueMs, finished.work_id AS resultWorkId,
            result.completed_at AS completedAt, result.result AS resultJson, result.brief AS resultBrief
          FROM runner_schedules s
          LEFT JOIN runner_schedule_occurrences o ON o.schedule_id = s.schedule_id
            AND o.due_ms = (SELECT MAX(due_ms) FROM runner_schedule_occurrences WHERE schedule_id = s.schedule_id)
          LEFT JOIN tasks t ON t.work_id = o.work_id
          LEFT JOIN runner_schedule_occurrences finished ON finished.schedule_id = s.schedule_id AND finished.due_ms = (
            SELECT MAX(occurrence.due_ms) FROM runner_schedule_occurrences occurrence
            JOIN tasks returned ON returned.work_id = occurrence.work_id
            WHERE occurrence.schedule_id = s.schedule_id AND returned.completed_at IS NOT NULL
          )
          LEFT JOIN tasks result ON result.work_id = finished.work_id
          ORDER BY s.schedule_id
        `).map(({ scheduleId, runner, intervalMs, nextDueMs, enabled, latestDueMs, latestWorkId, latestStatus,
          resultDueMs, resultWorkId, completedAt, resultJson, resultBrief }) => ({
          scheduleId, runner, intervalMs, enabled: Boolean(enabled), nextDueMs: enabled ? nextDueMs : null,
          ...schedulePlanFields(scheduleId),
          latestOccurrence: latestDueMs === null ? null : { dueMs: latestDueMs, workId: latestWorkId, status: latestStatus },
          lastResult: completedAt === null ? null : { dueMs: resultDueMs, workId: resultWorkId, completedAt,
            result: JSON.parse(resultBrief === HOST_MEMORY_PROFILE
              ? encodeHostMemoryResult(JSON.parse(resultJson))
              : encodeResult(JSON.parse(resultJson), SCHEDULE_BRIEF)) },
        }));
        const hostMemoryRunners = runners.filter(id => hostMemoryAvailable(byRunner(id), now));
        return { profile: PROFILE, runners, schedules, ...(hostMemoryRunners.length > 0 && { hostMemoryRunners }) };
      }, true);
    },
    disableSchedule(scheduleId) {
      return tx(() => {
        const row = requireSchedule(scheduleId);
        if (row.enabled) run('UPDATE runner_schedules SET enabled = 0 WHERE schedule_id = ?', scheduleId);
        return scheduleView({ ...row, enabled: 0 });
      });
    },
    tickSchedules() {
      return tx((now) => {
        expireUnstarted(now);
        const due = all(`SELECT ${SCHEDULE_COLUMNS} FROM runner_schedules
          WHERE enabled = 1 AND next_due_ms <= ? ORDER BY next_due_ms, schedule_id LIMIT ?`, now, SCHEDULE_BATCH_SIZE);
        return due.map(({ scheduleId, runner, nextDueMs: firstDueMs, intervalMs }) => {
          const { dueMs, earlierSkipped, nextDueMs, latestStartMs, late } = planScheduleOccurrence(firstDueMs, intervalMs, now);
          const plan = schedulePlan(scheduleId);
          let status = 'assigned';
          let workId = null;
          const available = plan ? hostMemoryAvailable(byRunner(runner), now) : runnerAvailable(runner, now);
          if (!available) status = 'skipped-runner-unavailable';
          else if (late) status = 'skipped-late';
          else if (openTask(runner)) status = 'skipped-busy';
          else {
            workId = randomUUID();
            insertAssignment(runner, workId, plan ? HOST_MEMORY_PROFILE : SCHEDULE_BRIEF);
          }
          run(`INSERT INTO runner_schedule_occurrences
            (schedule_id, due_ms, first_due_ms, earlier_skipped, decided_at_ms, latest_start_ms, status, work_id)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?)`, scheduleId, dueMs, firstDueMs, earlierSkipped, now, latestStartMs, status, workId);
          run('UPDATE runner_schedules SET next_due_ms = ? WHERE schedule_id = ?', nextDueMs, scheduleId);
          return { scheduleId, dueMs, firstDueMs, earlierSkipped, decidedAtMs: now, latestStartMs, status, workId, expiredAtMs: null };
        });
      });
    },
    reconcile(runner, workId, attemptId, disposition, reason) {
      if (![runner, workId, attemptId].every(validId)) fail(400, 'Invalid reconciliation identifiers');
      if (!RECONCILIATION_DISPOSITIONS.includes(disposition)) fail(400, 'Invalid reconciliation disposition');
      if (typeof reason !== 'string' || !reason.trim() || reason.length > 300 || /[\x00-\x1f\x7f]/u.test(reason)) {
        fail(400, 'Expected a one-line reconciliation reason of up to 300 characters');
      }
      return tx((now) => {
        const task = owned(workId, attemptId, runner);
        if (task.expired_at_ms !== null) fail(409, 'Assignment expired before start');
        if (task.result !== null) fail(409, 'Result already recorded');
        const prior = JSON.parse(task.reconciliation);
        if (prior && prior.disposition !== disposition) fail(409, 'Conflicting reconciliation disposition');
        const reconciliation = prior ?? { status: 'reconciled', disposition, reason: reason.trim(), reconciledAt: now };
        if (!prior) run('UPDATE tasks SET reconciliation = ? WHERE work_id = ?', JSON.stringify(reconciliation), workId);
        return { runner, workId, attemptId, ...reconciliation };
      });
    },
    claim(identity, reviewProfile, gitProfile, correctionProfile, bridgeEnabled = false, legacyEnabled = true,
      hostMemoryProfile) {
      if (reviewProfile !== undefined && reviewProfile !== REVIEW_PROFILE) fail(400, 'Unknown review profile');
      if (gitProfile !== undefined && gitProfile !== GIT_PROFILE) fail(400, 'Unknown Git preflight profile');
      if (hostMemoryProfile !== undefined && hostMemoryProfile !== HOST_MEMORY_PROFILE) fail(400, 'Unknown host memory profile');
      return tx((now) => {
        const row = authorized(identity, now);
        expireUnstarted(now, 'runner = ?', row.runner);
        const task = openTask(row.runner);
        if (!task) return null;
        const hostMemory = isHostMemoryAssignment(task);
        if (hostMemory !== (hostMemoryProfile === HOST_MEMORY_PROFILE) ||
            (hostMemory && !hostMemoryPeerAvailable(row, identity, now))) return null;
        const release = correctionFor(task);
        if (correctionProfile === CORRECTION_PROFILE && !release) return null;
        if (release && (correctionProfile !== CORRECTION_PROFILE || !correctionApproved(row, release)
          || !(isReviewBridgeRelease(release) ? bridgeEnabled && bridgeReady(task.work_id) : legacyEnabled)
          || (task.started_at === null && !correctionIsFresh(release, now)))) return null;
        const review = task.brief === REVIEW_PROFILE;
        if (review && (!reviewApproved(row.runner) || reviewProfile !== REVIEW_PROFILE)) return null;
        const snapshot = snapshotFor(task);
        const git = gitFor(task);
        if (git && (gitProfile !== GIT_PROFILE || !gitApproved(row.runner, git.repoId))) return null;
        const scope = release ? gitScope(release.repoId) : git ? gitScope(git.repoId) : review ? REVIEW_SCOPE : SCOPE;
        if (task.claim_receipt) return assignment(task, snapshot, git, release);
        const request = { requestId: task.attempt_id, workId: task.work_id, scope, expectedRevision: 0 };
        const decision = decideWorkClaim({ runnerId: row.runner, request }, {
          nowMs: now, grant: { runnerId: row.runner, scope, expiresAtMs: row.cert_until },
          work: { workId: task.work_id, scope, revision: 0, claimedBy: null }, prior: null,
        });
        if (decision.kind !== 'claim') fail(409, 'Claim rejected');
        const receipt = JSON.stringify(decision.record.receipt);
        run('UPDATE tasks SET claim_receipt = ? WHERE work_id = ?', receipt, task.work_id);
        return assignment({ ...task, claim_receipt: receipt }, snapshot, git, release);
      });
    },
    start(identity, workId, attemptId, checkCorrection, checkBridgeCorrection, correctionOnly = false) {
      const commit = (checkedRelease, observationDeadline, fresh) => {
        const outcome = tx((now) => {
          const row = authorized(identity, now);
          const task = owned(workId, attemptId, row.runner);
          const release = correctionFor(task);
          const bridged = isReviewBridgeRelease(release);
          if (correctionOnly && !bridged) fail(403, 'Expected the registered review assignment');
          if (release && (typeof (bridged ? checkBridgeCorrection : checkCorrection) !== 'function' ||
            (bridged && !bridgeReady(workId)) || !correctionApproved(row, release))) fail(403, 'Correction is not approved');
          if (task.brief === REVIEW_PROFILE && !reviewApproved(task.runner)) fail(403, 'Document review is not approved');
          const git = gitFor(task);
          if (git && !gitApproved(task.runner, git.repoId)) fail(403, 'Git preflight is not approved');
          if (task.expired_at_ms !== null) return { expiredAtMs: task.expired_at_ms };
          if (expireUnstarted(now, 'work_id = ?', workId)) return { expiredAtMs: now };
          if (isHostMemoryAssignment(task) && !hostMemoryPeerAvailable(row, identity, now)) {
            fail(403, 'Runner does not support host memory assignments');
          }
          if (release && !correctionIsFresh(release, now)) fail(409, 'Correction release is not fresh');
          if (task.reconciliation !== null) fail(409, 'Assignment reconciled');
          if (!task.claim_receipt || task.started_at !== null) fail(409, 'Start already recorded or not claimed');
          if (release && !checkedRelease) return { release };
          if (release && JSON.stringify(release) !== JSON.stringify(checkedRelease)) fail(409, 'Correction release changed');
          if (release && (performance.now() >= observationDeadline || (isReviewBridgeRelease(release) && !fresh(now)))) {
            fail(409, 'Pull request observation expired before start');
          }
          run('UPDATE tasks SET started_at = ? WHERE work_id = ?', now, workId);
          return { startedAt: now };
        });
        // Commit the expiry before returning the refusal, including for retries of the same attempt.
        if (outcome.expiredAtMs !== undefined) {
          throw Object.assign(new Error('Assignment expired before start'), { status: 409, receipt: {
            workId, attemptId, status: 'expired-unstarted', expiredAtMs: outcome.expiredAtMs,
          } });
        }
        return outcome;
      };
      const candidate = commit();
      if (!candidate.release) return candidate;
      return (async () => {
        const observationDeadline = performance.now() + 5000;
        const bridged = isReviewBridgeRelease(candidate.release);
        const check = bridged ? checkBridgeCorrection : checkCorrection;
        const confirmed = await check(Object.freeze(candidate.release));
        if (bridged ? typeof confirmed !== 'function' : confirmed !== true) {
          fail(409, 'Current pull request did not confirm the correction release');
        }
        return commit(candidate.release, observationDeadline, confirmed);
      })();
    },
    result(identity, workId, attemptId, result, correctionEnabled = false, checkBridge, correctionOnly = false) {
      const commit = (checkedRelease, observationDeadline, fresh) => tx((now) => {
        const row = authorized(identity, now);
        const task = owned(workId, attemptId, row.runner);
        const release = correctionFor(task);
        const bridged = isReviewBridgeRelease(release);
        if (correctionOnly && !bridged) fail(403, 'Expected the registered review assignment');
        if (release && (!(bridged ? typeof checkBridge === 'function' && bridgeReady(workId) : correctionEnabled) ||
          !correctionApproved(row, release))) fail(403, 'Correction is not approved');
        if (task.brief === REVIEW_PROFILE && !reviewApproved(task.runner)) fail(403, 'Document review is not approved');
        const git = gitFor(task);
        if (git && !gitApproved(task.runner, git.repoId)) fail(403, 'Git preflight is not approved');
        if (task.reconciliation !== null) {
          const { disposition, reconciledAt } = JSON.parse(task.reconciliation);
          throw Object.assign(new Error('Assignment reconciled'), { status: 409, receipt: {
            workId, attemptId, status: 'reconciled', disposition, reconciledAt,
          } });
        }
        if (task.started_at === null) fail(409, 'Start was not recorded');
        const snapshot = snapshotFor(task);
        const payload = release ? encodeCorrectionResult(result, release) : git ? encodeGitResult(result, git.expectedSha)
          : snapshot ? encodeReviewResult(result, snapshot)
          : isHostMemoryAssignment(task) ? encodeHostMemoryResult(result) : encodeResult(result, task.brief);
        if (task.result !== null && task.result !== payload) fail(409, 'Conflicting result');
        if (task.result === null) {
          if (bridged) {
            if (!correctionIsFresh(release, now)) fail(409, 'Correction release is not fresh');
            if (!checkedRelease) return { release };
            if (JSON.stringify(release) !== JSON.stringify(checkedRelease) ||
                performance.now() >= observationDeadline || !fresh(now)) {
              fail(409, 'Pull request observation expired before result');
            }
          }
          run('UPDATE tasks SET result = ?, completed_at = ? WHERE work_id = ?', payload, now, workId);
        }
        return { workId, attemptId, completedAt: task.completed_at ?? now };
      });
      const candidate = commit();
      if (!candidate.release) return candidate;
      return (async () => {
        const observationDeadline = performance.now() + 5000;
        const fresh = await checkBridge(Object.freeze(candidate.release));
        if (typeof fresh !== 'function') fail(409, 'Current pull request did not confirm the correction result');
        return commit(candidate.release, observationDeadline, fresh);
      })();
    },
    inspect() {
      return {
        runners: all('SELECT runner, fingerprint, state FROM runners ORDER BY runner').map(view),
        tasks: all('SELECT * FROM tasks ORDER BY work_id').map((task) => ({
          ...assignment(task, snapshotFor(task), gitFor(task), correctionFor(task), false), runner: task.runner,
          result: JSON.parse(task.result), completedAt: task.completed_at,
          ...(task.expired_at_ms !== null ? { expiredAtMs: task.expired_at_ms } : {}),
          ...(task.reconciliation !== null ? { reconciliation: JSON.parse(task.reconciliation) } : {}),
        })),
        gitGrants: all('SELECT runner, repo_id AS repoId FROM git_preflight_grants ORDER BY runner, repo_id')
          .map(({ runner, repoId }) => ({ runner, profile: GIT_PROFILE, scope: gitScope(repoId) })),
      };
    },
  };
}
