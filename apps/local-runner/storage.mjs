import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { decideWorkClaim } from '../../packages/hub-contracts/work-claim.ts';
import { encodeResult, expectedAnswer, fail, PROFILE, SCOPE, validId } from './protocol.mjs';
import { openDatabase } from './sqlite.mjs';

const INVITE_TTL_MS = 10 * 60 * 1000;
const digest = (token) => createHash('sha256').update(token).digest('hex');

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
    CREATE UNIQUE INDEX IF NOT EXISTS one_open_task_per_runner ON tasks(runner) WHERE result IS NULL;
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
  const byRunner = (runner) => get('SELECT * FROM runners JOIN invitations USING (runner) WHERE runner = ?', runner);
  const view = ({ runner, fingerprint, state }) => ({ runner, fingerprint, state, profile: PROFILE, scope: SCOPE });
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
  const assignment = (task) => ({
    workId: task.work_id, attemptId: task.attempt_id, profile: PROFILE, scope: SCOPE,
    brief: task.brief, receipt: JSON.parse(task.claim_receipt), startedAt: task.started_at,
  });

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
      if (!validId(workId)) fail(400, 'Invalid work ID');
      expectedAnswer(brief);
      return tx((now) => {
        const row = byRunner(runner);
        if (row?.state !== 'active' || now >= row.cert_until) fail(403, 'Runner is not active');
        const prior = get('SELECT * FROM tasks WHERE work_id = ?', workId);
        if (prior) {
          if (prior.runner !== runner || prior.brief !== brief) fail(409, 'Work ID already used');
          return { workId, runner };
        }
        if (get('SELECT work_id FROM tasks WHERE runner = ? AND result IS NULL', runner)) fail(409, 'Runner already has an open assignment');
        run('INSERT INTO tasks (work_id, runner, brief, attempt_id) VALUES (?, ?, ?, ?)', workId, runner, brief, randomUUID());
        return { workId, runner };
      });
    },
    claim(identity) {
      return tx((now) => {
        const row = authorized(identity, now);
        const task = get('SELECT * FROM tasks WHERE runner = ? AND result IS NULL', row.runner);
        if (!task) return null;
        if (task.claim_receipt) return assignment(task);
        const request = { requestId: task.attempt_id, workId: task.work_id, scope: SCOPE, expectedRevision: 0 };
        const decision = decideWorkClaim({ runnerId: row.runner, request }, {
          nowMs: now, grant: { runnerId: row.runner, scope: SCOPE, expiresAtMs: row.cert_until },
          work: { workId: task.work_id, scope: SCOPE, revision: 0, claimedBy: null }, prior: null,
        });
        if (decision.kind !== 'claim') fail(409, 'Claim rejected');
        const receipt = JSON.stringify(decision.record.receipt);
        run('UPDATE tasks SET claim_receipt = ? WHERE work_id = ?', receipt, task.work_id);
        return assignment({ ...task, claim_receipt: receipt });
      });
    },
    start(identity, workId, attemptId) {
      return tx((now) => {
        const task = owned(workId, attemptId, authorized(identity, now).runner);
        if (!task.claim_receipt || task.started_at !== null) fail(409, 'Start already recorded or not claimed');
        run('UPDATE tasks SET started_at = ? WHERE work_id = ?', now, workId);
        return { startedAt: now };
      });
    },
    result(identity, workId, attemptId, result) {
      return tx((now) => {
        const task = owned(workId, attemptId, authorized(identity, now).runner);
        if (task.started_at === null) fail(409, 'Start was not recorded');
        const payload = encodeResult(result, task.brief);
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
          ...assignment(task), runner: task.runner, result: JSON.parse(task.result), completedAt: task.completed_at,
        })),
      };
    },
  };
}
