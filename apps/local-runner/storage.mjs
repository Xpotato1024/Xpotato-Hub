import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { decideWorkClaim } from '../../packages/hub-contracts/work-claim.ts';
import { encodeResult, expectedAnswer, fail, PROFILE, RECONCILIATION_DISPOSITIONS, SCOPE, validId } from './protocol.mjs';
import { openDatabase } from './sqlite.mjs';
import { encodeReviewResult, REVIEW_PROFILE, REVIEW_SCOPE, validateSnapshot } from './document-review.mjs';

const INVITE_TTL_MS = 10 * 60 * 1000;
const digest = (token) => createHash('sha256').update(token).digest('hex');
const OPEN_TASK = 'result IS NULL AND reconciliation IS NULL';

export function openHub(path, clock = Date.now) {
  const db = openDatabase(path, `
    CREATE TABLE IF NOT EXISTS invitations (
      runner TEXT PRIMARY KEY, digest TEXT UNIQUE NOT NULL, expires INTEGER NOT NULL
    ) STRICT;
    CREATE TABLE IF NOT EXISTS runners (
      runner TEXT PRIMARY KEY REFERENCES invitations(runner),
      fingerprint TEXT UNIQUE NOT NULL, cert_until INTEGER NOT NULL,
      state TEXT NOT NULL CHECK (state IN ('pending', 'active', 'revoked'))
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
  `);
  const get = (sql, ...args) => db.prepare(sql).get(...args);
  const run = (sql, ...args) => db.prepare(sql).run(...args);
  const all = (sql) => db.prepare(sql).all();
  const tx = (operation) => {
    db.exec('BEGIN IMMEDIATE');
    try {
      const result = operation(clock());
      db.exec('COMMIT');
      return result;
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  };
  const hasReconciliation = () => get("SELECT name FROM pragma_table_info('tasks') WHERE name = 'reconciliation'");
  try {
    if (!hasReconciliation()) tx(() => {
      if (hasReconciliation()) return;
      db.exec(`
        ALTER TABLE tasks ADD COLUMN reconciliation TEXT;
        DROP INDEX IF EXISTS one_open_task_per_runner;
        CREATE UNIQUE INDEX one_open_task_per_runner ON tasks(runner) WHERE ${OPEN_TASK};
      `);
    });
  } catch (error) {
    db.close();
    throw error;
  }
  const byRunner = (runner) => get('SELECT * FROM runners JOIN invitations USING (runner) WHERE runner = ?', runner);
  const reviewApproved = (runner) => Boolean(get('SELECT runner FROM document_review_grants WHERE runner = ?', runner));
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
  const assignment = (task, snapshot, includeText = true) => ({
    workId: task.work_id, attemptId: task.attempt_id,
    profile: snapshot ? REVIEW_PROFILE : PROFILE, scope: snapshot ? REVIEW_SCOPE : SCOPE,
    ...(snapshot ? { snapshot: includeText ? snapshot : {
      version: snapshot.version, bytes: snapshot.bytes, sha256: snapshot.sha256,
    } } : { brief: task.brief }),
    receipt: JSON.parse(task.claim_receipt), startedAt: task.started_at,
  });

  function dispatch(runner, workId, brief, snapshot = null) {
    if (!validId(workId)) fail(400, 'Invalid work ID');
    return tx((now) => {
      const row = byRunner(runner);
      if (row?.state !== 'active' || now >= row.cert_until) fail(403, 'Runner is not active');
      if (snapshot && !reviewApproved(runner)) fail(403, 'Runner is not approved for document review');
      const prior = get('SELECT * FROM tasks WHERE work_id = ?', workId);
      if (prior) {
        if (prior.runner !== runner || prior.brief !== brief || (snapshot && snapshotFor(prior).text !== snapshot.text)) {
          fail(409, 'Work ID already used');
        }
        return { workId, runner };
      }
      if (get(`SELECT work_id FROM tasks WHERE runner = ? AND ${OPEN_TASK}`, runner)) fail(409, 'Runner already has an open assignment');
      run('INSERT INTO tasks (work_id, runner, brief, attempt_id) VALUES (?, ?, ?, ?)', workId, runner, brief, randomUUID());
      if (snapshot) run('INSERT INTO document_review_inputs VALUES (?, ?)', workId, JSON.stringify(snapshot));
      return { workId, runner };
    });
  }

  return {
    close: () => db.close(),
    invite(runner) {
      if (!validId(runner)) fail(400, 'Invalid Runner name');
      return tx((now) => {
        if (get('SELECT runner FROM invitations WHERE runner = ?', runner)) fail(409, 'Runner name already reserved');
        const token = randomBytes(32).toString('base64url');
        const expiresAt = now + INVITE_TTL_MS;
        run('INSERT INTO invitations VALUES (?, ?, ?)', runner, digest(token), expiresAt);
        return { runner, token, expiresAt, profile: PROFILE, scope: SCOPE };
      });
    },
    join(identity, token) {
      if (typeof token !== 'string' || !/^[A-Za-z0-9_-]{43}$/u.test(token)) fail(403, 'Invitation rejected');
      return tx((now) => {
        const invite = get('SELECT * FROM invitations WHERE digest = ?', digest(token));
        if (!invite || now < identity.validFrom || now >= identity.validTo) fail(403, 'Invitation rejected');
        const existing = byRunner(invite.runner);
        if (existing) {
          if (existing.fingerprint !== identity.fingerprint) fail(403, 'Invitation rejected');
          return view(authorized(identity, now, false));
        }
        if (now >= invite.expires || get('SELECT runner FROM runners WHERE fingerprint = ?', identity.fingerprint)) {
          fail(403, 'Invitation rejected');
        }
        run("INSERT INTO runners VALUES (?, ?, ?, 'pending')", invite.runner, identity.fingerprint, identity.validTo);
        return view(byRunner(invite.runner));
      });
    },
    approve(runner, fingerprint) {
      return tx((now) => {
        const row = byRunner(runner);
        if (!row || row.fingerprint !== fingerprint || row.state !== 'pending'
          || now >= row.expires || now >= row.cert_until) fail(409, 'Approval rejected');
        run("UPDATE runners SET state = 'active' WHERE runner = ?", runner);
        return view(byRunner(runner));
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
    revoke(runner) {
      return tx(() => {
        if (!byRunner(runner)) fail(404, 'Runner not found');
        run("UPDATE runners SET state = 'revoked' WHERE runner = ?", runner);
        return view(byRunner(runner));
      });
    },
    status(identity) {
      return view(authorized(identity, clock(), false));
    },
    dispatch(runner, workId, brief) {
      expectedAnswer(brief);
      return dispatch(runner, workId, brief);
    },
    dispatchReview(runner, workId, snapshot) {
      return dispatch(runner, workId, REVIEW_PROFILE, validateSnapshot(snapshot));
    },
    reconcile(runner, workId, attemptId, disposition, reason) {
      if (![runner, workId, attemptId].every(validId)) fail(400, 'Invalid reconciliation identifiers');
      if (!RECONCILIATION_DISPOSITIONS.includes(disposition)) fail(400, 'Invalid reconciliation disposition');
      if (typeof reason !== 'string' || !reason.trim() || reason.length > 300 || /[\x00-\x1f\x7f]/u.test(reason)) {
        fail(400, 'Expected a one-line reconciliation reason of up to 300 characters');
      }
      return tx((now) => {
        const task = owned(workId, attemptId, runner);
        if (task.result !== null) fail(409, 'Result already recorded');
        const prior = JSON.parse(task.reconciliation);
        if (prior && prior.disposition !== disposition) fail(409, 'Conflicting reconciliation disposition');
        const reconciliation = prior ?? { status: 'reconciled', disposition, reason: reason.trim(), reconciledAt: now };
        if (!prior) run('UPDATE tasks SET reconciliation = ? WHERE work_id = ?', JSON.stringify(reconciliation), workId);
        return { runner, workId, attemptId, ...reconciliation };
      });
    },
    claim(identity, reviewProfile) {
      if (reviewProfile !== undefined && reviewProfile !== REVIEW_PROFILE) fail(400, 'Unknown review profile');
      return tx((now) => {
        const row = authorized(identity, now);
        const task = get(`SELECT * FROM tasks WHERE runner = ? AND ${OPEN_TASK}`, row.runner);
        if (!task) return null;
        const review = task.brief === REVIEW_PROFILE;
        if (review && (!reviewApproved(row.runner) || reviewProfile !== REVIEW_PROFILE)) return null;
        const snapshot = snapshotFor(task);
        const scope = review ? REVIEW_SCOPE : SCOPE;
        if (task.claim_receipt) return assignment(task, snapshot);
        const request = { requestId: task.attempt_id, workId: task.work_id, scope, expectedRevision: 0 };
        const decision = decideWorkClaim({ runnerId: row.runner, request }, {
          nowMs: now, grant: { runnerId: row.runner, scope, expiresAtMs: row.cert_until },
          work: { workId: task.work_id, scope, revision: 0, claimedBy: null }, prior: null,
        });
        if (decision.kind !== 'claim') fail(409, 'Claim rejected');
        const receipt = JSON.stringify(decision.record.receipt);
        run('UPDATE tasks SET claim_receipt = ? WHERE work_id = ?', receipt, task.work_id);
        return assignment({ ...task, claim_receipt: receipt }, snapshot);
      });
    },
    start(identity, workId, attemptId) {
      return tx((now) => {
        const task = owned(workId, attemptId, authorized(identity, now).runner);
        if (task.brief === REVIEW_PROFILE && !reviewApproved(task.runner)) fail(403, 'Document review is not approved');
        if (task.reconciliation !== null) fail(409, 'Assignment reconciled');
        if (!task.claim_receipt || task.started_at !== null) fail(409, 'Start already recorded or not claimed');
        run('UPDATE tasks SET started_at = ? WHERE work_id = ?', now, workId);
        return { startedAt: now };
      });
    },
    result(identity, workId, attemptId, result) {
      return tx((now) => {
        const task = owned(workId, attemptId, authorized(identity, now).runner);
        if (task.brief === REVIEW_PROFILE && !reviewApproved(task.runner)) fail(403, 'Document review is not approved');
        if (task.reconciliation !== null) {
          const { disposition, reconciledAt } = JSON.parse(task.reconciliation);
          throw Object.assign(new Error('Assignment reconciled'), { status: 409, receipt: {
            workId, attemptId, status: 'reconciled', disposition, reconciledAt,
          } });
        }
        if (task.started_at === null) fail(409, 'Start was not recorded');
        const snapshot = snapshotFor(task);
        const payload = snapshot ? encodeReviewResult(result, snapshot) : encodeResult(result, task.brief);
        if (task.result !== null && task.result !== payload) fail(409, 'Conflicting result');
        if (task.result === null) {
          run('UPDATE tasks SET result = ?, completed_at = ? WHERE work_id = ?', payload, now, workId);
        }
        return { workId, attemptId, completedAt: task.completed_at ?? now };
      });
    },
    inspect() {
      return {
        runners: all('SELECT runner, fingerprint, state FROM runners ORDER BY runner').map(view),
        tasks: all('SELECT * FROM tasks ORDER BY work_id').map((task) => ({
          ...assignment(task, snapshotFor(task), false), runner: task.runner, result: JSON.parse(task.result), completedAt: task.completed_at,
          ...(task.reconciliation !== null ? { reconciliation: JSON.parse(task.reconciliation) } : {}),
        })),
      };
    },
  };
}
