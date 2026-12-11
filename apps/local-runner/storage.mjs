import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { decideWorkClaim } from '../../packages/hub-contracts/work-claim.ts';
import { encodeResult, expectedAnswer, fail, PROFILE, RECONCILIATION_DISPOSITIONS, SCOPE, sumBrief, validId } from './protocol.mjs';
import { openDatabase } from './sqlite.mjs';
import { encodeReviewResult, REVIEW_PROFILE, REVIEW_SCOPE, validateSnapshot } from './document-review.mjs';
import { parseScheduleTiming, planScheduleOccurrence, SCHEDULE_BATCH_SIZE, SCHEDULE_GRACE_MS } from './schedule.mjs';
import { CORRECTION_PROFILE, correctionIsFresh, correctionRelease, encodeCorrectionResult, encodeGitResult,
  GIT_PROFILE, gitInput, gitScope } from './git-contract.mjs';
import { RESEARCH_EVIDENCE_SUMMARY_PROFILE, matchResearchEvidenceScope, bindResearchAggregate } from '../../packages/hub-contracts/research-evidence-summary.mjs';
import { hostMemoryTask, isHostMemoryResult } from './host-memory-task.mjs';

const registeredGitWorkId = workId => typeof workId === 'string' && /^handoff-[a-f0-9]{56}$/u.test(workId);
const INVITE_TTL_MS = 10 * 60 * 1000;
const HOST_MEMORY_CAPABILITY_TTL_MS = 5 * 60 * 1000;
const digest = (token) => createHash('sha256').update(token).digest('hex');
const OPEN_TASK = 'result IS NULL AND reconciliation IS NULL AND expired_at_ms IS NULL';
const SCHEDULE_BRIEF = sumBrief('17, 25');
const SCHEDULE_HISTORY_LIMIT = 50;
const SCHEDULE_OCCURRENCE_STATUS = `CASE WHEN t.completed_at IS NOT NULL THEN 'result-recorded'
  WHEN t.reconciliation IS NOT NULL THEN 'reconciled'
  WHEN t.expired_at_ms IS NOT NULL THEN 'expired-unstarted'
  WHEN t.started_at IS NOT NULL THEN 'start-authorized'
  ELSE o.status END`;
const SCHEDULE_COLUMNS = `schedule_id AS scheduleId, runner, first_due_ms AS firstDueMs,
  interval_ms AS intervalMs, next_due_ms AS nextDueMs, enabled`;
const {
  kind: HOST_MEMORY_KIND, planRevision: HOST_MEMORY_REVISION, wireProfile: HOST_MEMORY_PROFILE,
} = hostMemoryTask;
const isResearchAssignment = task => task?.brief === RESEARCH_EVIDENCE_SUMMARY_PROFILE;
const isHostMemoryAssignment = (task) => task.brief === HOST_MEMORY_PROFILE;
const expiredUnissuedReady = new WeakMap();

export const readyRegisteredReviewQueue = hub => {
  try {
    const registered = expiredUnissuedReady.get(hub);
    return registered?.isReady() === true ? registered : null;
  } catch { return null; }
};

export const isExpiredUnissuedSealingReady = hub => readyRegisteredReviewQueue(hub) !== null;

const hostMemoryPeerIsCurrent = (row, identity, now) =>
  row.fingerprint === identity?.fingerprint && /^(?:[0-9A-F]{2}:){31}[0-9A-F]{2}$/u.test(row.fingerprint) &&
  [now, row.cert_until, identity.validFrom, identity.validTo].every(Number.isSafeInteger) &&
  now >= identity.validFrom && now < identity.validTo && now < row.cert_until;

function encodeHostMemoryResult(value) {
  if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
    const status = Object.getOwnPropertyDescriptor(value, 'status');
    if (status && Object.hasOwn(status, 'value') && status.value === 'worker-failed' &&
        Reflect.ownKeys(value).length === 1) {
      return JSON.stringify({ status: 'worker-failed' });
    }
  }
  if (!isHostMemoryResult(value)) fail(400, 'メモリ採取結果が不正です');
  return JSON.stringify({
    status: 'completed',
    collectedAtMs: value.collectedAtMs,
    totalBytes: value.totalBytes,
    freeBytes: value.freeBytes,
  });
}

export function openHub(path, clock = Date.now, { existing = false, readOnly = false, resolveResearchScope,
  resolveExpiredUnissuedApproval } = {}) {
  const db = openDatabase(path, existing ? 'PRAGMA trusted_schema = OFF;' : `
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
    CREATE TABLE IF NOT EXISTS expired_correction_releases (
      work_id TEXT PRIMARY KEY,
      review_attempt_id TEXT UNIQUE NOT NULL,
      release TEXT NOT NULL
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
  let hasHostMemorySchema;
  try {
    if (!hasTaskColumn('reconciliation') || !hasTaskColumn('expired_at_ms') || !hasDeadline()) {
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
      });
    }
    const { count } = get(`SELECT COUNT(*) AS count FROM sqlite_schema
      WHERE type = 'table' AND name IN ('runner_schedule_plans', 'runner_host_memory_capabilities')`);
    if (count === 1) fail(503, 'メモリ採取用の保存領域が不完全です');
    hasHostMemorySchema = count === 2;
  } catch (error) {
    db.close();
    throw error;
  }
  const byRunner = (runner) => get('SELECT * FROM runners JOIN invitations USING (runner) WHERE runner = ?', runner);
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
    hostMemoryPeerIsCurrent(row, identity, now) && hostMemoryAvailable(row, now);
  const openTask = (runner) => get(`SELECT * FROM tasks WHERE runner = ? AND ${OPEN_TASK}`, runner);
  const expireUnstarted = (now, scope = '1', ...args) => run(`
    UPDATE tasks SET expired_at_ms = ?
    WHERE ${OPEN_TASK} AND started_at IS NULL AND ${scope}
      AND ((SELECT latest_start_ms FROM runner_schedule_occurrences WHERE work_id = tasks.work_id) < ?
        OR (SELECT expires_at_ms FROM correction_releases WHERE work_id = tasks.work_id) <= ? ${hasResearchTable ? 'OR (tasks.brief = ? AND (SELECT lease_until FROM research_evidence_assignments WHERE work_id = tasks.work_id) <= ?)' : ''})
  `, now, ...args, now, now, ...(hasResearchTable ? [RESEARCH_EVIDENCE_SUMMARY_PROFILE, now] : [])).changes;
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
    const planFields = schedulePlanFields(row.scheduleId);
    return { ...row, enabled: Boolean(row.enabled), profile: planFields.plan ? HOST_MEMORY_PROFILE : PROFILE, ...planFields };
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
  // A pre-registration ledger can contain an ordinary row under a now-
  // reserved ID. Existing Git-shaped rows remain ambiguous and fail closed.
  const legacyNonGit = task => Boolean(task && registeredGitWorkId(task.work_id) &&
    task.brief !== GIT_PROFILE &&
    !get('SELECT 1 FROM git_preflight_inputs WHERE work_id = ?', task.work_id));
  const correctionFor = (task) => {
    if (task.brief !== CORRECTION_PROFILE) return null;
    const row = get('SELECT release FROM correction_releases WHERE work_id = ?', task.work_id);
    if (!row) fail(500, 'Correction release missing');
    return correctionRelease(JSON.parse(row.release));
  };
  const correctionApproved = (row, release) => row.runner === release.runner && row.fingerprint === release.fingerprint
    && gitApproved(row.runner, release.repoId);
  const correctionRunnerAvailable = (release, now) => {
    const row = byRunner(release.runner);
    return row?.state === 'active' && now < row.cert_until && correctionApproved(row, release);
  };
  const expiredCorrectionRelease = (workId, attemptId) => get(
    'SELECT * FROM expired_correction_releases WHERE work_id = ? OR review_attempt_id = ?', workId, attemptId);
  const hasExpiredCorrectionReleases = Boolean(get(
    "SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'expired_correction_releases'"));
  const expiredSchemaReady = () => {
    if (!hasExpiredCorrectionReleases) return false;
    const table = get("SELECT strict FROM pragma_table_list WHERE schema = 'main' AND name = 'expired_correction_releases' AND type = 'table'");
    const columns = all("SELECT name, type, [notnull], pk, hidden FROM pragma_table_xinfo('expired_correction_releases')");
    const expected = [
      { name: 'work_id', type: 'TEXT', notnull: 1, pk: 1, hidden: 0 },
      { name: 'review_attempt_id', type: 'TEXT', notnull: 1, pk: 0, hidden: 0 },
      { name: 'release', type: 'TEXT', notnull: 1, pk: 0, hidden: 0 },
    ];
    const uniqueAttempt = all("SELECT name FROM pragma_index_list('expired_correction_releases') WHERE [unique] = 1 AND partial = 0")
      .some(({ name }) => {
        const index = all('SELECT name FROM pragma_index_info(?) ORDER BY seqno', name);
        return index.length === 1 && index[0].name === 'review_attempt_id';
      });
    return table?.strict === 1 && isDeepStrictEqual(columns.map(row => ({ ...row })), expected) && uniqueAttempt;
  };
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

  // Unrecognized or modern reserved rows cannot use a compatibility path.
  const registeredOnly = task => registeredGitWorkId(task.work_id) && !legacyNonGit(task);
  function requireRegisteredPermit(task, row, git, permit, now) {
    if (registeredOnly(task)) {
      if (!permit || !git || permit.runnerId !== row.runner || permit.fingerprint !== row.fingerprint ||
          permit.repoId !== git.repoId || permit.expectedSha !== git.expectedSha ||
          !Number.isSafeInteger(permit.expiresAtMs) || now >= permit.expiresAtMs) {
        fail(403, 'Registered Git requires the exact live Hub lease');
      }
    } else if (permit !== undefined) fail(403, 'Not registered Git work');
  }

  function claimTask(row, task, snapshot, git, release, review, now) {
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
  }

  function dispatch(runner, workId, brief, { snapshot, git, registeredFingerprint } = {}) {
    if (!validId(workId) || registeredGitWorkId(workId) !== (registeredFingerprint !== undefined)) fail(400, 'Invalid work ID');
    return tx((now) => {
      if (!runnerAvailable(runner, now) || (registeredFingerprint !== undefined &&
          byRunner(runner).fingerprint !== registeredFingerprint)) fail(403, 'Runner is not active');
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

  const researchEnabled = !readOnly && typeof resolveResearchScope === 'function';
  if (researchEnabled && !existing) db.exec(`
    CREATE TABLE IF NOT EXISTS research_evidence_assignments (
      work_id TEXT PRIMARY KEY REFERENCES tasks(work_id),
      project_id TEXT NOT NULL, task_id TEXT NOT NULL, run_id TEXT NOT NULL,
      fence INTEGER NOT NULL, selector TEXT NOT NULL, lease_until INTEGER NOT NULL,
      UNIQUE(project_id,task_id,run_id,fence)
    ) STRICT;
    CREATE TABLE IF NOT EXISTS research_evidence_aggregates (
      work_id TEXT PRIMARY KEY REFERENCES research_evidence_assignments(work_id),
      aggregate TEXT NOT NULL
    ) STRICT;
  `);
  const hasResearchTable = Boolean(get(
    "SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'research_evidence_assignments'"));
  const hasResearchAggregates = Boolean(get(
    "SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'research_evidence_aggregates'"));
  const researchRow = workId => get('SELECT * FROM research_evidence_assignments WHERE work_id = ?',workId);
  const researchStored = (identity,workId,attemptId,operation,now) => {
    if (!validId(workId) || !validId(attemptId) || !hasResearchTable) fail(403,'Research scope unavailable');
    const row = authorized(identity,now);
    if (!hostMemoryPeerIsCurrent(row,identity,now)) fail(403,'Research scope unavailable');
    const task = owned(workId,attemptId,row.runner);
    if (!isResearchAssignment(task)) fail(403,'Research scope unavailable');
    const stored = researchRow(workId);
    if (!stored || now >= stored.lease_until || task.reconciliation !== null || task.expired_at_ms !== null) {
      fail(403,'Research scope unavailable');
    }
    const selector = JSON.parse(stored.selector);
    const proof = resolveResearchScope({operation,workId,runnerId:row.runner,
      fingerprint:row.fingerprint,projectId:stored.project_id,selector:Object.freeze(selector),nowMs:now});
    if (proof?.projectId !== stored.project_id ||
        !matchResearchEvidenceScope(selector,proof.activeScope,now)) fail(403,'Research scope unavailable');
    return {task,stored,selector,row,proof};
  };
  const researchTerminal = (task,selector) => Object.freeze({
    profile:RESEARCH_EVIDENCE_SUMMARY_PROFILE,workId:task.work_id,attemptId:task.attempt_id,
    taskId:selector.taskId,runId:selector.runId,fence:selector.fence,
    startedAt:task.started_at,completedAt:task.completed_at,inputSha256:selector.inputSha256,
    resultDigest:task.result,
  });
  const researchOperations = researchEnabled ? {
    reserveResearch(identity,workId,projectId,request) {
      if (!validId(workId) || (typeof projectId !== 'string' || !/^hub-project-[0-9a-f]{64}$/u.test(projectId)) || !hasResearchTable || !validId(request?.assignmentId)) {
        fail(403,'Research scope unavailable');
      }
      return tx(now => {
        const row = authorized(identity,now);
        if (!hostMemoryPeerIsCurrent(row,identity,now)) fail(403,'Research scope unavailable');
        const proof = resolveResearchScope({operation:'reserve',workId,runnerId:row.runner,
          fingerprint:row.fingerprint,projectId,selector:request,nowMs:now});
        const selector = matchResearchEvidenceScope(request,proof?.activeScope,now);
        if (!selector || proof.projectId !== projectId) fail(403,'Research scope unavailable');
        const prior = get('SELECT * FROM tasks WHERE work_id = ?',workId);
        if (prior) {
          const {task,stored} = researchStored(identity,workId,selector.assignmentId,'reserve',now);
          if (stored.project_id !== projectId || stored.selector !== JSON.stringify(selector)) {
            fail(409,'Research assignment mismatch');
          }
          return {workId,attemptId:task.attempt_id};
        }
        if (get('SELECT 1 FROM research_evidence_assignments WHERE project_id=? AND task_id=? AND run_id=? AND fence=?',
            projectId,selector.taskId,selector.runId,selector.fence) ||
            get('SELECT 1 FROM tasks WHERE attempt_id=?',selector.assignmentId)) fail(409,'Research assignment already used');
        if (openTask(row.runner)) fail(409,'Runner already has an open assignment');
        run('INSERT INTO tasks (work_id,runner,brief,attempt_id) VALUES (?,?,?,?)',
          workId,row.runner,RESEARCH_EVIDENCE_SUMMARY_PROFILE,selector.assignmentId);
        run('INSERT INTO research_evidence_assignments VALUES (?,?,?,?,?,?,?)',
          workId,projectId,selector.taskId,selector.runId,selector.fence,JSON.stringify(selector),
          Math.min(proof.activeScope.leaseExpiresAtMs,row.cert_until,identity.validTo));
        return {workId,attemptId:selector.assignmentId};
      });
    },
    claimResearch(identity,workId,attemptId) {
      return tx(now => {
        const {task,row,selector,stored} = researchStored(identity,workId,attemptId,'claim',now);
        if (task.completed_at !== null || task.started_at !== null) fail(409,'Research start already recorded');
        if (!task.claim_receipt) {
          const scope = {workspaceId:selector.slot,projectId:stored.project_id,repoId:'no-repository'};
          const decision = decideWorkClaim({runnerId:row.runner,request:{requestId:attemptId,workId,scope,
            expectedRevision:0}},{nowMs:now,grant:{runnerId:row.runner,scope,expiresAtMs:row.cert_until},
            work:{workId,scope,revision:0,claimedBy:null},prior:null});
          if (decision.kind !== 'claim') fail(409,'Research claim rejected');
          run('UPDATE tasks SET claim_receipt=? WHERE work_id=?',JSON.stringify(decision.record.receipt),workId);
        }
        return {workId,attemptId,state:'claimed'};
      });
    },
    startResearch(identity,workId,attemptId) {
      return tx(now => {
        const {task} = researchStored(identity,workId,attemptId,'start',now);
        if (!task.claim_receipt || task.completed_at !== null) fail(409,'Research start not available');
        if (task.started_at !== null) return {state:'start-already-recorded',startedAt:task.started_at};
        run('UPDATE tasks SET started_at=? WHERE work_id=?',now,workId);
        return {state:'start-recorded',startedAt:now};
      });
    },
    resultResearch(identity,workId,attemptId,terminal) {
      return tx(now => {
        const {task,selector,proof} = researchStored(identity,workId,attemptId,'result',now);
        if (task.started_at === null || now < task.started_at) fail(409,'Research start not recorded');
        const aggregatePresent = Boolean(terminal && Object.hasOwn(terminal,'record'));
        const required = ['state','inputSha256','resultDigest',...(aggregatePresent ? ['record'] : [])];
        const matching = terminal && Object.getPrototypeOf(terminal) === Object.prototype &&
          Reflect.ownKeys(terminal).length === required.length && required.every(key =>
            Object.hasOwn(Object.getOwnPropertyDescriptor(terminal,key) ?? {},'value')) &&
          terminal.state === 'computed' && terminal.inputSha256 === selector.inputSha256 &&
          typeof terminal.resultDigest === 'string' && /^[0-9a-f]{64}$/u.test(terminal.resultDigest);
        if (!matching) fail(400,'Invalid research computation terminal');
        if (task.result !== null && task.result !== terminal.resultDigest) fail(409,'Research terminal conflict');
        if (proof.resultDigest !== terminal.resultDigest) fail(403,'Research computation proof unavailable');
        let aggregate;
        if (aggregatePresent) {
          if (!hasResearchAggregates || proof.aggregateAllowed !== true) fail(403,'Research aggregate not authorized');
          const validated = bindResearchAggregate(terminal.record,selector.unit,selector.inputSha256);
          if (!validated || validated.resultDigest !== terminal.resultDigest) fail(400,'Invalid research aggregate');
          aggregate = JSON.stringify(validated.aggregate);
          if (task.result !== null && aggregate !== get(
            'SELECT aggregate FROM research_evidence_aggregates WHERE work_id=?',workId)?.aggregate) {
            fail(409,'Research aggregate already finalized');
          }
        }
        if (task.result === null) {
          run('UPDATE tasks SET result=?, completed_at=? WHERE work_id=?',terminal.resultDigest,now,workId);
          if (aggregatePresent) run('INSERT INTO research_evidence_aggregates VALUES (?,?)',workId,aggregate);
        }
        return researchTerminal({...task,result:terminal.resultDigest,completed_at:task.completed_at ?? now},selector);
      });
    },
    readResearchAggregate(identity,workId,attemptId) {
      return tx(now => {
        const {task,selector,proof} = researchStored(identity,workId,attemptId,'read-aggregate',now);
        if (!hasResearchAggregates || proof.aggregateAllowed !== true) fail(403,'Research aggregate not authorized');
        if (task.completed_at === null) return null;
        const stored = get('SELECT aggregate FROM research_evidence_aggregates WHERE work_id=?',workId);
        if (!stored) return null;
        const validated = bindResearchAggregate(JSON.parse(stored.aggregate),selector.unit,selector.inputSha256);
        if (!validated || validated.resultDigest !== task.result || proof.resultDigest !== task.result) {
          fail(409,'Research aggregate proof mismatch');
        }
        return validated;
      },true);
    },
    readResearchTerminal(identity,workId,attemptId) {
      return tx(now => {
        const {task,selector} = researchStored(identity,workId,attemptId,'read-terminal',now);
        return task.completed_at === null ? null : researchTerminal(task,selector);
      },true);
    },
  } : {};

  const hub = {
    ...researchOperations,
    close: () => { expiredUnissuedReady.delete(hub); db.close(); },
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
        run("UPDATE runners SET state = 'revoked' WHERE runner = ?", runner);
        return view(byRunner(runner));
      });
    },
    status(identity) {
      return view(authorized(identity, clock(), false));
    },
    // Read-only host preflight; a real Runner proves key possession again on start.
    readGitEnrollment(runner, repoId) {
      if (!validId(runner) || !validId(repoId)) return null;
      const row = get(`SELECT r.runner, r.fingerprint, r.cert_until AS certUntilMs, g.repo_id AS repoId
        FROM runners r JOIN git_preflight_grants g ON g.runner = r.runner
        WHERE r.runner = ? AND g.repo_id = ? AND r.state = 'active' AND r.cert_until > ?`,
      runner, repoId, clock());
      return row ? { ...row } : null;
    },
    setHostMemoryCapability(identity) {
      if (readOnly || !hasHostMemorySchema) fail(503, 'メモリ採取用の保存領域を利用できません');
      return tx((now) => {
        const row = authorized(identity, now);
        if (!hostMemoryPeerIsCurrent(row, identity, now)) fail(403, 'Runner の証明書が無効です');
        const expiresAt = Math.min(now + HOST_MEMORY_CAPABILITY_TTL_MS, row.cert_until, identity.validTo);
        run(`INSERT INTO runner_host_memory_capabilities (runner, fingerprint, expires_at_ms)
          VALUES (?, ?, ?)
          ON CONFLICT(runner) DO UPDATE SET
            fingerprint = excluded.fingerprint, expires_at_ms = excluded.expires_at_ms`,
        row.runner, row.fingerprint, expiresAt);
        return { runner: row.runner, profile: HOST_MEMORY_PROFILE, expiresAt };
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
    // Host-only queue bridge. Reserved IDs cannot be started through the unbound route.
    dispatchRegisteredGit(runner, fingerprint, workId, repoId, expectedSha) {
      if (typeof fingerprint !== 'string' || !/^(?:[0-9A-F]{2}:){31}[0-9A-F]{2}$/u.test(fingerprint)) {
        fail(400, 'Registered Runner fingerprint required');
      }
      return dispatch(runner, workId, GIT_PROFILE, { git: gitInput(repoId, expectedSha), registeredFingerprint: fingerprint });
    },
    isLegacyNonGitWork(workId) {
      return registeredGitWorkId(workId) && legacyNonGit(get('SELECT * FROM tasks WHERE work_id = ?', workId));
    },
    readRegisteredGit(workId) {
      if (!registeredGitWorkId(workId)) fail(400, 'Registered Git work ID required');
      const task = get('SELECT * FROM tasks WHERE work_id = ?', workId);
      if (!task) return null;
      const target = gitFor(task);
      if (task.brief !== GIT_PROFILE || !target) fail(409, 'Registered Git work mismatch');
      return { workId, runner: task.runner, attemptId: task.attempt_id, ...target,
        startedAt: task.started_at, completedAt: task.completed_at, result: JSON.parse(task.result),
        reconciliation: JSON.parse(task.reconciliation), expiredAtMs: task.expired_at_ms };
    },
    releaseCorrection(workId, value) {
      if (!validId(workId) || registeredGitWorkId(workId)) fail(400, 'Invalid work ID');
      const release = correctionRelease(value);
      return tx((now) => {
        if (!correctionRunnerAvailable(release, now)) {
          fail(403, 'Correction Runner or repository is not approved');
        }
        if (!correctionIsFresh(release, now)) fail(409, 'Correction release is not fresh');
        const task = get('SELECT * FROM tasks WHERE work_id = ?', workId);
        if (task?.runner === release.runner && task.reconciliation === null && task.expired_at_ms === null &&
            isDeepStrictEqual(correctionFor(task), release)) {
          return { workId, runner: release.runner };
        }
        if (task ||
          get('SELECT 1 FROM correction_releases WHERE review_attempt_id = ?', release.attemptId) ||
          (hasExpiredCorrectionReleases && expiredCorrectionRelease(workId, release.attemptId))) {
          fail(409, 'Correction already released');
        }
        expireUnstarted(now, 'runner = ?', release.runner);
        if (openTask(release.runner)) fail(409, 'Runner already has an open assignment');
        insertAssignment(release.runner, workId, CORRECTION_PROFILE);
        run('INSERT INTO correction_releases VALUES (?, ?, ?, ?)', workId, release.attemptId, release.expiresAt,
          JSON.stringify(release));
        return { workId, runner: release.runner };
      });
    },
    createSchedule(scheduleId, runner, firstUtc, intervalSeconds, plan) {
      if (![scheduleId, runner].every(validId)) fail(400, 'Invalid schedule or Runner ID');
      if (plan !== undefined && (!plan || typeof plan !== 'object' || Array.isArray(plan) ||
          Object.keys(plan).length !== 2 || !Object.hasOwn(plan, 'kind') || !Object.hasOwn(plan, 'planRevision') ||
          plan.kind !== HOST_MEMORY_KIND || plan.planRevision !== HOST_MEMORY_REVISION)) {
        fail(400, '未対応の定期実行プランです');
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
          fail(403, 'Runner でメモリ採取が有効になっていません');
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
          WHERE schedule_id = ? ORDER BY due_ms DESC LIMIT ?`, scheduleId, SCHEDULE_HISTORY_LIMIT).map((row) => ({ ...row })),
      }), true);
    },
    scheduleHistory(scheduleId) {
      return tx(() => {
        if (!validId(scheduleId) || !findSchedule(scheduleId)) fail(404, 'Schedule not found');
        return all(`SELECT o.due_ms AS dueMs,
          ${SCHEDULE_OCCURRENCE_STATUS} AS status,
          o.first_due_ms AS firstDueMs, o.earlier_skipped AS earlierSkipped, o.decided_at_ms AS decidedAtMs
          FROM runner_schedule_occurrences o LEFT JOIN tasks t ON t.work_id = o.work_id
          WHERE o.schedule_id = ? ORDER BY o.due_ms DESC LIMIT ?`, scheduleId, SCHEDULE_HISTORY_LIMIT)
          .map(({ dueMs, status, firstDueMs, earlierSkipped, decidedAtMs }) => ({
            dueMs, status,
            // Only persisted scheduler decisions count; reads and disabled intervals never invent events.
            ...(earlierSkipped > 0 || status === 'skipped-late' ? {
              missed: { firstDueMs, earlierSkipped, skippedLate: status === 'skipped-late', decidedAtMs },
            } : {}),
          }));
      }, true);
    },
    scheduleOverview() {
      return tx((now) => {
        const runners = all("SELECT runner FROM runners WHERE state = 'active' AND cert_until > ? ORDER BY runner", now)
          .map(({ runner }) => runner).filter(validId);
        const schedules = all(`
          SELECT s.schedule_id AS scheduleId, s.runner, s.interval_ms AS intervalMs,
            s.next_due_ms AS nextDueMs, s.enabled, o.due_ms AS latestDueMs, o.work_id AS latestWorkId,
            ${SCHEDULE_OCCURRENCE_STATUS} AS latestStatus,
            t.claim_receipt IS NOT NULL AS latestHasClaim, o.latest_start_ms AS latestStartMs,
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
        `).map(({ scheduleId, runner, intervalMs, nextDueMs, enabled, latestDueMs, latestWorkId, latestStatus, latestHasClaim, latestStartMs,
          resultDueMs, resultWorkId, completedAt, resultJson, resultBrief }) => ({
          scheduleId, runner, intervalMs, enabled: Boolean(enabled), nextDueMs: enabled ? nextDueMs : null,
          ...(enabled && now > nextDueMs + SCHEDULE_GRACE_MS && { nextOccurrenceOverdue: true }),
          ...schedulePlanFields(scheduleId),
          nextOccurrenceState: !enabled ? 'disabled' : nextDueMs <= now ? 'due' : 'scheduled',
          latestOccurrence: latestDueMs === null ? null : {
            dueMs: latestDueMs, workId: latestWorkId, status: latestStatus,
            // A durable claim receipt shows Hub dispatch, not provider process start.
            dispatchState: latestHasClaim ? 'dispatched' : latestStatus === 'assigned' && now <= latestStartMs
              ? 'pending-dispatch' : 'not-dispatched',
          },
          lastResult: completedAt === null ? null : { dueMs: resultDueMs, workId: resultWorkId, completedAt,
            result: JSON.parse(resultBrief === HOST_MEMORY_PROFILE
              ? encodeHostMemoryResult(JSON.parse(resultJson))
              : encodeResult(JSON.parse(resultJson), SCHEDULE_BRIEF)) },
        }));
        const hostMemoryRunners = runners.filter(runner => hostMemoryAvailable(byRunner(runner), now));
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
    resumeSchedule(scheduleId) {
      return tx((now) => {
        const row = requireSchedule(scheduleId);
        if (!runnerAvailable(row.runner, now)) fail(403, 'Runner is not active');
        if (schedulePlan(scheduleId) && !hostMemoryAvailable(byRunner(row.runner), now)) {
          fail(403, 'Runner でメモリ採取が有効になっていません');
        }
        if (row.enabled) return scheduleView(row);

        const { firstDueMs, intervalMs, nextDueMs } = row;
        const maxDateMs = 8.64e15;
        if (![firstDueMs, nextDueMs, now].every(value => Number.isSafeInteger(value) && Math.abs(value) <= maxDateMs) ||
            !Number.isSafeInteger(intervalMs) || intervalMs < 60_000 || intervalMs > 86_400_000 ||
            intervalMs % 1000 !== 0 || nextDueMs < firstDueMs) {
          fail(409, '予定の時刻または間隔が不正です');
        }
        const interval = BigInt(intervalMs);
        const next = BigInt(nextDueMs);
        if ((next - BigInt(firstDueMs)) % interval !== 0n) fail(409, '予定の時刻または間隔が不正です');
        const elapsed = BigInt(now) - next;
        const resumeDue = elapsed < 0n ? next : next + (elapsed / interval + 1n) * interval;
        if (resumeDue > BigInt(maxDateMs)) fail(409, '再開後の予定時刻が範囲外です');
        const dueMs = Number(resumeDue);
        run('UPDATE runner_schedules SET enabled = 1, next_due_ms = ? WHERE schedule_id = ?', dueMs, scheduleId);
        return scheduleView({ ...row, enabled: 1, nextDueMs: dueMs });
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
        if (isResearchAssignment(task)) fail(403, 'Research scope unavailable');
        if (task.expired_at_ms !== null) fail(409, 'Assignment expired before start');
        if (task.result !== null) fail(409, 'Result already recorded');
        const prior = JSON.parse(task.reconciliation);
        if (prior && prior.disposition !== disposition) fail(409, 'Conflicting reconciliation disposition');
        const reconciliation = prior ?? { status: 'reconciled', disposition, reason: reason.trim(), reconciledAt: now };
        if (!prior) run('UPDATE tasks SET reconciliation = ? WHERE work_id = ?', JSON.stringify(reconciliation), workId);
        return { runner, workId, attemptId, ...reconciliation };
      });
    },
    claim(identity, reviewProfile, gitProfile, correctionProfile, hostMemoryProfile) {
      if (reviewProfile !== undefined && reviewProfile !== REVIEW_PROFILE) fail(400, 'Unknown review profile');
      if (gitProfile !== undefined && gitProfile !== GIT_PROFILE) fail(400, 'Unknown Git preflight profile');
      if (hostMemoryProfile !== undefined && hostMemoryProfile !== HOST_MEMORY_PROFILE) {
        fail(400, '未対応のメモリ採取プロファイルです');
      }
      if (hostMemoryProfile !== undefined &&
          [reviewProfile, gitProfile, correctionProfile].some(profile => profile !== undefined)) {
        fail(400, 'メモリ採取プロファイルは単独で指定してください');
      }
      return tx((now) => {
        const row = authorized(identity, now);
        const prior = openTask(row.runner);
        if (isResearchAssignment(prior)) {
          expireUnstarted(now,'work_id = ?',prior.work_id);
          return null;
        }
        if (prior && registeredOnly(prior)) return null;
        expireUnstarted(now, 'runner = ?', row.runner);
        const task = openTask(row.runner);
        if (!task || registeredOnly(task) || isResearchAssignment(task)) return null;
        const hostMemory = isHostMemoryAssignment(task);
        if (hostMemory !== (hostMemoryProfile === HOST_MEMORY_PROFILE) ||
            (hostMemory && !hostMemoryPeerAvailable(row, identity, now))) {
          return null;
        }
        const release = correctionFor(task);
        if (correctionProfile === CORRECTION_PROFILE && !release) return null;
        if (release && (correctionProfile !== CORRECTION_PROFILE || !correctionApproved(row, release)
          || (task.started_at === null && !correctionIsFresh(release, now)))) return null;
        const review = task.brief === REVIEW_PROFILE;
        if (review && (!reviewApproved(row.runner) || reviewProfile !== REVIEW_PROFILE)) return null;
        const snapshot = snapshotFor(task);
        const git = gitFor(task);
        if (git && (gitProfile !== GIT_PROFILE || !gitApproved(row.runner, git.repoId))) return null;
        return claimTask(row, task, snapshot, git, release, review, now);
      });
    },
    // Fixed listener only: no profile selection and no scan or mutation of unrelated assignments.
    claimRegisteredGit(identity, workId, attemptId, registered) {
      return tx((now) => {
        const row = authorized(identity, now);
        const task = owned(workId, attemptId, row.runner);
        const git = gitFor(task);
        if (!registeredGitWorkId(workId) || !git || row.runner !== registered?.runnerId ||
            row.fingerprint !== registered.fingerprint || git.repoId !== registered.repoId ||
            git.expectedSha !== registered.expectedSha || !gitApproved(row.runner, git.repoId) ||
            !Number.isSafeInteger(registered.expiresAtMs) || now >= registered.expiresAtMs ||
            task.completed_at !== null || task.expired_at_ms !== null || task.reconciliation !== null) {
          fail(403, 'Registered Git claim requires the exact live Hub lease');
        }
        return claimTask(row, task, null, git, null, false, now);
      });
    },
    start(identity, workId, attemptId, correctionEnabled = false, registered) {
      const outcome = tx((now) => {
        const row = authorized(identity, now);
        const task = owned(workId, attemptId, row.runner);
        if (isResearchAssignment(task)) fail(403, 'Research scope unavailable');
        const release = correctionFor(task);
        if (release && (!correctionEnabled || !correctionApproved(row, release))) fail(403, 'Correction is not approved');
        if (task.brief === REVIEW_PROFILE && !reviewApproved(task.runner)) fail(403, 'Document review is not approved');
        const git = gitFor(task);
        if (git && !gitApproved(task.runner, git.repoId)) fail(403, 'Git preflight is not approved');
        requireRegisteredPermit(task, row, git, registered, now);
        if (task.expired_at_ms !== null) return { expiredAtMs: task.expired_at_ms };
        if (expireUnstarted(now, 'work_id = ?', workId)) return { expiredAtMs: now };
        if (isHostMemoryAssignment(task) && !hostMemoryPeerAvailable(row, identity, now)) {
          fail(403, 'Runner でメモリ採取が有効になっていません');
        }
        if (release && !correctionIsFresh(release, now)) fail(409, 'Correction release is not fresh');
        if (task.reconciliation !== null) fail(409, 'Assignment reconciled');
        if (!task.claim_receipt || task.started_at !== null) fail(409, 'Start already recorded or not claimed');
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
    },
    result(identity, workId, attemptId, result, correctionEnabled = false, registered) {
      return tx((now) => {
        const row = authorized(identity, now);
        const task = owned(workId, attemptId, row.runner);
        if (isResearchAssignment(task)) fail(403, 'Research scope unavailable');
        // A recorded start permits result delivery after the capability lease lapses.
        if (isHostMemoryAssignment(task) && (!hasHostMemorySchema || !hostMemoryPeerIsCurrent(row, identity, now))) {
          fail(403, 'Runner のメモリ採取結果を受領できません');
        }
        const release = correctionFor(task);
        if (release && (!correctionEnabled || !correctionApproved(row, release))) fail(403, 'Correction is not approved');
        if (task.brief === REVIEW_PROFILE && !reviewApproved(task.runner)) fail(403, 'Document review is not approved');
        const git = gitFor(task);
        if (git && !gitApproved(task.runner, git.repoId)) fail(403, 'Git preflight is not approved');
        requireRegisteredPermit(task, row, git, registered, now);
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
          run('UPDATE tasks SET result = ?, completed_at = ? WHERE work_id = ?', payload, now, workId);
        }
        return { workId, attemptId, completedAt: task.completed_at ?? now };
      });
    },
    readCorrectionOutcome(workId, value) {
      if (!validId(workId) || registeredGitWorkId(workId)) fail(400, 'Invalid work ID');
      const expected = correctionRelease(value);
      return tx((now) => {
        const task = get('SELECT * FROM tasks WHERE work_id = ?', workId);
        if (!task) {
          if (!hasExpiredCorrectionReleases) return null;
          const prior = expiredCorrectionRelease(workId, expected.attemptId);
          if (prior && (prior.work_id !== workId || !isDeepStrictEqual(JSON.parse(prior.release), expected))) {
            fail(409, 'Correction release mismatch');
          }
          if (!prior) {
            if (now < expected.expiresAt) return null;
            const runner = byRunner(expected.runner);
            // A stored grant proves prior approval even after revocation or certificate expiry.
            if (!runner || !correctionApproved(runner, expected)) {
              // The injected synchronous resolver is a trusted runtime capability. It must
              // return the current durable intake binding, not an assertion from a caller.
              let proof;
              try { proof = resolveExpiredUnissuedApproval?.(workId); } catch { /* fail closed */ }
              if (!proof || !isDeepStrictEqual(proof, { workId, release: expected })) {
                fail(403, 'Correction is not approved');
              }
            }
            if (openTask(expected.runner) ||
                get('SELECT 1 FROM tasks WHERE attempt_id = ?', expected.attemptId) ||
                get('SELECT 1 FROM correction_releases WHERE review_attempt_id = ?', expected.attemptId)) return null;
            // Seal the non-issuance in the same ledger that could have accepted the release.
            run('INSERT INTO expired_correction_releases VALUES (?, ?, ?)', workId, expected.attemptId,
              JSON.stringify(expected));
          }
          return { status: 'expired-unissued', workId, release: expected };
        }
        const release = correctionFor(task);
        if (task.runner !== expected.runner || !isDeepStrictEqual(release, expected)) {
          fail(409, 'Correction release mismatch');
        }
        const receipt = { workId, runner: task.runner };
        const evidence = { workId, attemptId: task.attempt_id, release, receipt };
        // Terminal evidence from this ledger carries no Runner result.
        if (task.result === null && task.completed_at === null) {
          if (task.reconciliation !== null) return { status: 'reconciled', ...evidence };
          if (task.started_at === null && (task.expired_at_ms !== null || now >= release.expiresAt)) {
            if (task.expired_at_ms === null && !expireUnstarted(now, 'work_id = ?', workId)) {
              fail(500, 'Inconsistent correction expiry');
            }
            return { status: 'expired-unstarted', ...evidence };
          }
        }
        if (!correctionRunnerAvailable(release, now)) {
          // Only a complete, internally consistent ledger entry can release the
          // caller's busy state after the grant disappears. Never expose its result.
          try {
            const row = byRunner(release.runner);
            const binding = get('SELECT * FROM correction_releases WHERE work_id = ?', workId);
            const claim = JSON.parse(task.claim_receipt);
            if (!row || row.runner !== release.runner || row.fingerprint !== release.fingerprint || !binding ||
                binding.review_attempt_id !== release.attemptId || binding.expires_at_ms !== release.expiresAt ||
                task.brief !== CORRECTION_PROFILE || !validId(task.attempt_id) ||
                task.reconciliation !== null || task.expired_at_ms !== null ||
                ![now, task.started_at, task.completed_at].every(Number.isSafeInteger) ||
                !correctionIsFresh(release, task.started_at) || task.completed_at < task.started_at ||
                task.completed_at > now || task.result === null ||
                !isDeepStrictEqual(claim, { requestId: task.attempt_id, expectedRevision: 0,
                  status: 'claimed', revision: 1 })) throw new Error('Invalid terminal evidence');
            encodeCorrectionResult(JSON.parse(task.result), release);
            return { status: 'reconciled', ...evidence };
          } catch {
            fail(403, 'Correction is not approved');
          }
        }
        if (task.result === null && task.completed_at === null) {
          return { status: task.started_at === null ? 'pending' : 'running' };
        }
        if (task.result === null || task.started_at === null || task.claim_receipt === null ||
            task.completed_at === null || task.completed_at < task.started_at) {
          fail(500, 'Inconsistent correction outcome');
        }
        const result = JSON.parse(encodeCorrectionResult(JSON.parse(task.result), release));
        return { status: result.status, ...evidence,
          startedAt: task.started_at, completedAt: task.completed_at, result };
      });
    },
    inspect() {
      return {
        runners: all('SELECT runner, fingerprint, state FROM runners ORDER BY runner').map(view),
        tasks: all('SELECT * FROM tasks ORDER BY work_id').filter(task => !isResearchAssignment(task)).map((task) => ({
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
  if (!readOnly && typeof resolveExpiredUnissuedApproval === 'function' &&
      resolveExpiredUnissuedApproval.constructor?.name !== 'AsyncFunction' &&
      get("SELECT file FROM pragma_database_list WHERE name = 'main'")?.file && expiredSchemaReady()) {
    expiredUnissuedReady.set(hub, Object.freeze({
      isReady: expiredSchemaReady,
      releaseCorrection: hub.releaseCorrection.bind(hub),
      readCorrectionOutcome: hub.readCorrectionOutcome.bind(hub),
    }));
  }
  return hub;
}
