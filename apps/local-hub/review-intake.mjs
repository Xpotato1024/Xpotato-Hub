import { createHash, timingSafeEqual } from 'node:crypto';
import { closeSync, lstatSync, openSync } from 'node:fs';
import { isAbsolute } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { clearInterval, setInterval } from 'node:timers';
import { isDeepStrictEqual } from 'node:util';
import { correctionRelease } from '../local-runner/git-contract.mjs';
import { expectedAnswer, sumBrief } from '../local-runner/protocol.mjs';
import { applyCorrection } from '../review-acceptance-fixture/correction-queue.mjs';
import { decideWorkClaim } from '../../packages/hub-contracts/work-claim.ts';
import { localReviewPullNumber } from '../../public/model.mjs';
import { correctionBinding, sameCorrectionBinding } from './correction-revision.mjs';
import { CORRECTION_PROFILE } from './supervised-correction.mjs';

const applicationId = 0x48554249; // HUBI
const recipient = 'local-correction-fixture';
const operator = 'local-context-operator';
const arithmeticProfile = 'fixture-arithmetic';
const sha = /^[a-f0-9]{40}$/;
const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const text = (value, limit) => typeof value === 'string' && value.length <= limit && value.trim().length > 0 &&
  value.isWellFormed() && !value.includes('\0');
const hasKeys = (value, keys) => value && typeof value === 'object' && !Array.isArray(value) &&
  Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));
const fail = (status, code) => Object.assign(new Error(code), { status });
const reviewUnavailable = retryable => Object.assign(fail(503, 'review-unavailable'), { retryable });

export function initReviewIntake(path) {
  if (!isAbsolute(path)) throw new Error('absolute database path required');
  closeSync(openSync(path, 'wx', 0o600));
  const db = new DatabaseSync(path);
  try {
    db.exec(`BEGIN IMMEDIATE;
      CREATE TABLE intake (
        id TEXT PRIMARY KEY, scope TEXT NOT NULL, entry TEXT NOT NULL, supplement TEXT, attempt TEXT
      ) STRICT;
      PRAGMA application_id = ${applicationId};
      COMMIT;`);
  } finally {
    db.close();
  }
}

function withLedger(path, fn) {
  if (!isAbsolute(path) || !lstatSync(path).isFile()) throw fail(503, 'ledger-unavailable');
  const db = new DatabaseSync(path);
  try {
    if (db.prepare('PRAGMA application_id').get().application_id !== applicationId) throw fail(503, 'ledger-unavailable');
    db.exec('PRAGMA busy_timeout = 3000; BEGIN IMMEDIATE;');
    const result = fn(db);
    db.exec('COMMIT;');
    return result;
  } finally {
    db.close(); // Rolls back an unfinished transaction.
  }
}

const browserOperations = {
  inspect: [], submit: ['scopeId', 'feedback'], direct: ['scopeId'],
};
const operatorOperations = {
  inspect: [], supplement: ['scopeId', 'supplement'], run: ['scopeId'],
  'start-correction': ['scopeId', 'attemptId'], 'finish-correction': ['scopeId', 'attemptId'],
  'observe-correction': ['scopeId', 'attemptId'], 'abandon-correction': ['scopeId', 'attemptId'],
  'dispatch-registered': ['scopeId', 'attemptId'], 'finish-registered': ['scopeId', 'attemptId'],
};
const storedOperations = new Set(['finish-correction', 'observe-correction', 'abandon-correction']);
const registeredOperations = new Set(['dispatch-registered', 'finish-registered']);
const registeredReconcileIntervalMs = 5_000;
const canFinish = status => status === 'running' || status === 'pending-verification';

function intakeView(view, elevated) {
  if (elevated) return view;
  const { scope, state, original, attempt, handoff } = view;
  return { scope, state, original,
    attempt: attempt?.registered ? { ...attempt, registered: { state: attempt.registered.state } } : attempt,
    ...(handoff ? { handoff } : {}) };
}

function correctionEpoch(db) {
  const { started, busy } = db.prepare(`SELECT count(json_extract(attempt, '$.startedAt')) AS started,
    count(CASE WHEN json_extract(attempt, '$.status') IN ('running', 'pending-verification', 'needs-reconciliation', 'registered') THEN 1 END) AS busy
    FROM intake`).get();
  if (busy) throw fail(409, 'correction-reconciliation-required');
  return started;
}

function supplementOf(value) {
  if (!hasKeys(value, ['source', 'interpretation', 'unresolved']) ||
      !hasKeys(value.source, ['kind', 'reference', 'evidence']) ||
      !['review-observation', 'human-clarification'].includes(value.source.kind) ||
      !text(value.source.reference, 500) || !text(value.source.evidence, 2000) ||
      !text(value.interpretation, 2000) || !Array.isArray(value.unresolved) ||
      value.unresolved.length > 10 || !value.unresolved.every(item => text(item, 500))) {
    throw fail(400, 'invalid-supplement');
  }
  const { kind, reference, evidence } = value.source;
  return { source: { kind, reference, evidence }, interpretation: value.interpretation, unresolved: value.unresolved };
}

function targetFor(task, observed) {
  const { repository, repositoryId, installationId, ownerId, pullId, number, baseSha, headSha } = observed;
  const projectId = 'project:' + digest(task.project);
  const scopeId = digest([projectId, task.id, repository, repositoryId, installationId, ownerId, pullId, number, baseSha, headSha]);
  return {
    scopeId, projectId, taskId: task.id, repository, repositoryId: String(repositoryId),
    installationId: String(installationId), ownerId: String(ownerId), prId: String(pullId), number, baseSha, headSha,
  };
}

function apply(queue, context, command) {
  try {
    return applyCorrection(queue, context, command).state[0];
  } catch (error) {
    if (['request unavailable', 'request version conflict', 'command ID conflict', 'review or request ID conflict']
      .includes(error.message)) throw fail(409, 'intake-conflict');
    throw error;
  }
}

function transact(db, scope, body, supplement, elevated, correction, now, result) {
  const { operation, feedback } = body;
  const { scopeId, projectId, repositoryId, taskId, prId, baseSha, headSha } = scope;
  const locator = { projectId, repositoryId, taskId, requestId: scopeId };
  const current = { projectId, repositoryId, taskId, prId, baseSha, headSha, reviewId: scopeId, reviewedRevision: 1 };
  const review = { ...current, runId: `submission:${scopeId}`, resultId: `review:${scopeId}`, authorId: 'pr-submission', fence: 1 };
  const context = {
    current, review, actor: { id: elevated ? operator : 'local-owner', role: elevated ? 'resident' : 'human',
      scope: current, correctionGrant: true },
    routePolicy: { mode: 'mediated', version: 1, recipientId: recipient, residentId: operator },
  };
  const row = db.prepare('SELECT scope, entry, supplement, attempt FROM intake WHERE id = ?').get(scopeId);
  const storedScope = row ? JSON.parse(row.scope) : scope;
  let entry = row && JSON.parse(row.entry);
  let attempt = row?.attempt && JSON.parse(row.attempt);
  let proposed = row?.supplement && JSON.parse(row.supplement);
  const acknowledge = (runId = attempt.attemptId, runnerId = recipient) => {
    const assignment = { ...locator, target: current, id: runId, recipientId: recipient,
      releaseCommandId: entry.releaseReceipt.commandId, runnerId,
      workerId: runnerId, hostId: 'local', executionAllowed: true };
    const activeRun = { ...locator, ...assignment, runId, assignmentId: assignment.id,
      status: 'active', fence: attempt.fence };
    entry = apply([entry], {
      ...context, assignment, activeRun, actor: { ...context.actor, id: runnerId, role: 'runner' },
    }, {
      ...locator, operation: 'ack', commandId: `run:${scopeId}`, expectedVersion: 2,
      runId: activeRun.runId, fence: activeRun.fence,
    });
  };
  const saveAttempt = () => db.prepare('UPDATE intake SET entry = ?, attempt = ? WHERE id = ?')
    .run(JSON.stringify(entry), JSON.stringify(attempt), scopeId);
  let handoff;

  if (operation === 'submit') {
    entry = apply(entry ? [entry] : [], context, {
      ...locator, operation: 'queue', commandId: `save:${scopeId}`, target: current, feedback,
    });
    if (!row) db.prepare('INSERT INTO intake (id, scope, entry) VALUES (?, ?, ?)')
      .run(scopeId, JSON.stringify(scope), JSON.stringify(entry));
  } else if (operation === 'direct' || operation === 'supplement') {
    if (!entry) throw fail(409, 'intake-conflict');
    if (correction && operation === 'direct' && proposed?.unresolved.length) throw fail(409, 'unresolved-input');
    if (supplement?.unresolved.length) {
      if (entry.state !== 'awaiting_intake') throw fail(409, 'intake-conflict');
      proposed = supplement;
    } else {
      entry = apply([entry], context, {
        ...locator, operation: 'release', commandId: `${operation}:${scopeId}`, expectedVersion: 1,
        recipientId: recipient, mode: elevated ? 'resident' : 'human_direct',
        ...(supplement ? { note: JSON.stringify(supplement) } : {}),
      });
      proposed = supplement ?? proposed;
      if (!attempt) {
        attempt = { taskId, attemptId: `correction:${scopeId}`, previousAttemptId: review.runId,
          fence: 2, status: 'assigned', release: entry.releaseReceipt,
          profile: correction ? CORRECTION_PROFILE : arithmeticProfile };
        if (correction) attempt.binding = correctionBinding(storedScope, attempt);
      }
    }
    db.prepare('UPDATE intake SET entry = ?, supplement = ?, attempt = ? WHERE id = ?')
      .run(JSON.stringify(entry), proposed ? JSON.stringify(proposed) : null, attempt ? JSON.stringify(attempt) : null, scopeId);
  } else if (operation === 'run') {
    if (correction || attempt?.profile === CORRECTION_PROFILE) throw fail(409, 'supervised-correction-required');
    if (!attempt) throw fail(409, 'intake-conflict');
    // An old untyped release could have been supervised. Only replay an existing arithmetic receipt.
    if (attempt.profile !== arithmeticProfile &&
        !(attempt.profile === undefined && attempt.receipt?.profile === arithmeticProfile)) {
      throw fail(409, 'intake-conflict');
    }
    if (!attempt.receipt) {
      if (attempt.status !== 'assigned' || entry.state !== 'released') throw fail(409, 'intake-conflict');
      acknowledge();
      const payload = { scope: storedScope, original: entry.request.feedback,
        supplement: entry.addendum ? JSON.parse(entry.addendum.text) : null };
      attempt = { ...attempt, status: 'completed', receipt: {
        profile: arithmeticProfile, payloadSha256: digest(payload), answer: expectedAnswer(sumBrief('17, 25')),
        acknowledgement: entry.acknowledgementReceipt,
      } };
      saveAttempt();
    }
  } else if (operation === 'reserve-registered' || operation === 'sync-registered') {
    if (!entry || !attempt || attempt.attemptId !== body.attemptId || !isDeepStrictEqual(scope, storedScope) ||
        !sameCorrectionBinding(attempt.binding, correctionBinding(scope, attempt)) ||
        attempt.profile !== CORRECTION_PROFILE || proposed?.unresolved.length) throw fail(409, 'stale-attempt');
    if (operation === 'reserve-registered' && !attempt.registered) {
      if (attempt.status !== 'assigned' || entry.state !== 'released' || correctionEpoch(db) !== result.epoch ||
          !result.measurement || !result.fresh(now)) throw fail(409, 'registered-preflight');
      attempt = { ...attempt, start: result.measurement, startedAt: now, status: 'registered',
        registered: { queueId: result.queueId, release: result.release, state: 'pending' } };
      saveAttempt();
    } else if (operation === 'sync-registered') {
      const { assignment, queueId, release, evidence, fresh, rejected } = result;
      const registered = attempt.registered;
      if (!registered || registered.queueId !== queueId || !isDeepStrictEqual(registered.release, release) ||
          (registered.assignmentId && registered.assignmentId !== assignment?.attemptId)) {
        throw fail(409, 'registered-assignment-conflict');
      }
      if (attempt.status === 'registered') {
        const previous = { ...registered };
        if (assignment) registered.assignmentId = assignment.attemptId;
        if (assignment?.retired || (!assignment && now >= release.expiresAt)) {
          registered.state = 'retired';
          attempt = { ...attempt, status: 'abandoned', abandonedAt: now };
        } else if (assignment?.result && (rejected || assignment.result.status !== 'verified' ||
            (evidence && (assignment.result.diffSha256 !== evidence.diffSha256 ||
             assignment.result.fileSha256 !== evidence.fileSha256)))) {
          registered.state = 'rejected';
          attempt = { ...attempt, status: 'abandoned', abandonedAt: now };
        } else if (assignment && !assignment.approved) {
          registered.state = 'not-approved';
          if (assignment.result) attempt = { ...attempt, status: 'abandoned', abandonedAt: now };
        } else if (assignment?.result && evidence && fresh?.(now) && assignment.startedAt !== null &&
            assignment.completedAt >= assignment.startedAt && assignment.startedAt >= release.releasedAt &&
            assignment.startedAt < release.expiresAt && assignment.result.status === 'verified' &&
            assignment.result.headSha === evidence.preEditHeadSha &&
            isDeepStrictEqual(assignment.result.changedPaths, evidence.changedPaths) &&
            assignment.result.diffSha256 === evidence.diffSha256 && assignment.result.fileSha256 === evidence.fileSha256) {
          acknowledge(assignment.attemptId, assignment.runner);
          registered.state = 'completed';
          attempt = { ...attempt, status: 'completed', receipt: { ...evidence, completedAt: now,
            registered: { workId: assignment.workId, attemptId: assignment.attemptId, runnerId: assignment.runner,
              startedAt: assignment.startedAt, completedAt: assignment.completedAt },
            acknowledgement: entry.acknowledgementReceipt } };
        } else if (assignment) {
          registered.state = assignment.completedAt !== null ? 'pending-verification'
            : assignment.startedAt !== null ? 'running' : 'queued';
        }
        if (attempt.status !== 'registered' || !isDeepStrictEqual(registered, previous)) saveAttempt();
      }
    }
  } else if (operation === 'start-correction' || storedOperations.has(operation)) {
    if (correction?.repositoryId !== repositoryId) throw fail(403, 'correction-not-allowlisted');
    if (!attempt || attempt.attemptId !== body.attemptId) throw fail(409, 'stale-attempt');
    if (attempt.registered) throw fail(409, 'registered-correction-required');
    if (proposed?.unresolved.length) throw fail(409, 'unresolved-input');
    const binding = correctionBinding(scope, attempt);
    if (attempt.profile !== CORRECTION_PROFILE || !sameCorrectionBinding(attempt.binding, binding)) {
      throw fail(409, 'stale-attempt');
    }
    if (operation === 'start-correction') {
      if (attempt.status !== 'assigned' || entry.state !== 'released') throw fail(409, 'intake-conflict');
      if (correctionEpoch(db) !== result.epoch || !result.measurement) throw fail(409, 'checkout-preflight');
      const { measurement } = result;
      const runnerScope = { workspaceId: 'local-pilot', projectId, repoId: repositoryId };
      const claim = decideWorkClaim({
        runnerId: recipient,
        request: { requestId: attempt.attemptId, workId: scopeId, scope: runnerScope, expectedRevision: 0 },
      }, {
        nowMs: now, grant: { runnerId: recipient, scope: runnerScope, expiresAtMs: body.expiresAt },
        work: { workId: scopeId, scope: runnerScope, revision: 0, claimedBy: null }, prior: null,
      });
      if (claim.kind !== 'claim') throw fail(409, 'correction-claim-rejected');
      handoff = { binding, file: measurement.file, original: entry.request.feedback,
        supplement: entry.addendum ? JSON.parse(entry.addendum.text) : null, release: attempt.release };
      attempt = { ...attempt, start: measurement, status: 'running',
        startedAt: now, claimReceipt: claim.record.receipt };
      saveAttempt();
    } else if (operation === 'finish-correction' && canFinish(attempt.status)) {
      const { evidence, fresh, expiresAt, retryable } = result;
      const { unpromotedEvidence, ...assigned } = attempt;
      const verified = evidence?.profile === attempt.profile && sameCorrectionBinding(binding, evidence.binding) &&
        (attempt.status === 'running' || isDeepStrictEqual(evidence, unpromotedEvidence));
      if (verified && fresh?.(now)) {
        acknowledge();
        delete assigned.reason;
        attempt = { ...assigned, status: 'completed', receipt: { ...evidence, completedAt: now,
          acknowledgement: entry.acknowledgementReceipt } };
      } else if (verified && (retryable || now >= expiresAt)) {
        attempt = { ...assigned, status: 'pending-verification',
          reason: 'post-edit-review-unavailable', unpromotedEvidence: evidence };
      } else {
        const historical = unpromotedEvidence ?? (verified ? evidence : null);
        attempt = { ...assigned, status: 'needs-reconciliation',
          reason: verified ? 'post-edit-review-rejected' : 'post-edit-verification',
          ...(historical ? { unpromotedEvidence: historical } : {}) };
      }
      saveAttempt();
    } else if (operation === 'abandon-correction' &&
        (canFinish(attempt.status) || attempt.status === 'needs-reconciliation')) {
      attempt = { ...attempt, status: 'abandoned', abandonedAt: now };
      saveAttempt();
    }
  }

  return intakeView({
    scope: storedScope, state: entry?.state ?? 'empty', original: entry?.request.feedback ?? null,
    attempt: attempt ?? null, supplement: proposed ?? null, ...(handoff ? { handoff } : {}),
  }, elevated);
}

async function readBody(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > 65536) throw fail(413, 'input-too-large');
    chunks.push(chunk);
  }
  try {
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks)));
  } catch {
    throw fail(400, 'invalid-json');
  }
}

export function createReviewIntake({ path, operatorKey, taskId, readReview, reviewRepo, clock = Date.now,
  correction, registered }) {
  if (typeof path !== 'string' || !isAbsolute(path) || !/^[a-f0-9]{64}$/.test(operatorKey ?? '') ||
      !/^[a-z0-9][a-z0-9-]{1,79}$/.test(taskId ?? '') || typeof readReview !== 'function') {
    throw new Error('レビュー受付の DB・運用者キー・対象タスク・読み取り設定を確認してください');
  }
  if (registered && (!correction || typeof registered.openQueue !== 'function' ||
      !/^[a-z0-9][a-z0-9-]{0,63}$/.test(registered.runner ?? '') ||
      !/^[a-z0-9][a-z0-9-]{0,63}$/.test(registered.repoId ?? '') ||
      !/^(?:[0-9A-F]{2}:){31}[0-9A-F]{2}$/.test(registered.fingerprint ?? '') ||
      !Number.isSafeInteger(registered.expectedBytes) || registered.expectedBytes < 0 ||
      registered.expectedBytes > 16 * 1024 || !/^[a-f0-9]{64}$/.test(registered.expectedSha256 ?? ''))) {
    throw new Error('登録 Runner の既存キュー、識別情報、リポジトリと完成ファイルの承認を確認してください');
  }
  const expectedKey = Buffer.from(digest(`Bearer ${operatorKey}`));
  let reconcileTimer;
  function readStored(db, body) {
    const row = db.prepare('SELECT scope, attempt FROM intake WHERE id = ?').get(body.scopeId);
    const scope = row && JSON.parse(row.scope);
    const attempt = row?.attempt && JSON.parse(row.attempt);
    if (!scope || scope.taskId !== taskId || scope.baseSha !== body.baseSha || scope.headSha !== body.headSha) {
      throw fail(409, 'stale-attempt');
    }
    return { scope, attempt };
  }
  async function observeReview(body, readTasks, expected) {
    const findTask = async () => (await readTasks()).tasks.find(task => task.id === taskId);
    const task = await findTask();
    const number = localReviewPullNumber(task?.sourceUrl, reviewRepo);
    if (number === null) throw fail(404, 'task-unavailable');
    if (expected && (number !== expected.number || `project:${digest(task.project)}` !== expected.projectId)) {
      throw fail(409, 'stale-review');
    }
    const observed = await readReview(number, undefined, expected);
    const latest = await findTask();
    if (latest?.sourceUrl !== task.sourceUrl || latest.project !== task.project) throw fail(409, 'stale-review');
    if (!['observed', 'no-checks'].includes(observed?.status)) {
      throw reviewUnavailable(observed?.status === 'unavailable' && observed.retryable === true);
    }
    if (observed.pullState !== 'open' || observed.repository !== reviewRepo || observed.number !== number ||
        ![observed.repositoryId, observed.installationId, observed.ownerId, observed.pullId].every(id =>
          (typeof id === 'number' || typeof id === 'string') && /^[1-9][0-9]{0,19}$/.test(String(id))) ||
        observed.baseSha !== body.baseSha || observed.headSha !== body.headSha) throw fail(409, 'stale-review');
    const scope = targetFor(latest, observed);
    if (body.operation !== 'inspect' && body.scopeId !== scope.scopeId) throw fail(409, 'stale-review');
    const { observedAt, expiresAt } = observed;
    const now = clock();
    if (!Number.isSafeInteger(observedAt) || !Number.isSafeInteger(expiresAt) ||
        observedAt > now || expiresAt <= observedAt) throw reviewUnavailable(false);
    const fresh = at => observedAt <= at && at < expiresAt;
    if (!fresh(now)) throw reviewUnavailable(true);
    return { scope, fresh, expiresAt };
  }
  const allowedRelease = release => release.runner === registered.runner && release.fingerprint === registered.fingerprint &&
    release.repoId === registered.repoId && release.repositoryId === correction.repositoryId &&
    release.expectedBytes === registered.expectedBytes && release.expectedSha256 === registered.expectedSha256;
  async function checkReviewBridge(release, scopeId, assignmentId, queueId, readTasks) {
    if (!registered || !allowedRelease(release)) return null;
    try {
      const body = { scopeId, baseSha: release.baseSha, headSha: release.headSha };
      const { scope, attempt } = withLedger(path, db => readStored(db, body));
      if (attempt?.status !== 'registered' || attempt.registered?.queueId !== queueId ||
          attempt.registered.assignmentId !== assignmentId || !isDeepStrictEqual(attempt.registered.release, release)) {
        return null;
      }
      return (await observeReview(body, readTasks, scope)).fresh;
    } catch {
      return null;
    }
  }
  async function runRegistered(body, readTasks) {
    if (!registered) throw fail(403, 'registered-correction-disabled');
    if (body.attemptId !== `correction:${body.scopeId}`) throw fail(409, 'stale-attempt');
    const { scope, attempt } = withLedger(path, db => readStored(db, body));
    if (scope.repositoryId !== correction.repositoryId) throw fail(403, 'correction-not-allowlisted');
    if (!attempt || attempt.attemptId !== body.attemptId || attempt.profile !== CORRECTION_PROFILE) {
      throw fail(409, 'stale-attempt');
    }
    const transactRegistered = (operation, result) => withLedger(path, db =>
      transact(db, scope, { ...body, operation }, undefined, true, correction, clock(), result));
    const queue = registered.openQueue();
    try {
      const reconcile = body.operation === 'reconcile-registered';
      const dispatch = body.operation === 'dispatch-registered';
      const queueId = queue.correctionQueueId();
      let view;
      let outbox = attempt.registered;
      if (!outbox) {
        if (!dispatch || attempt.status !== 'assigned') throw fail(409, 'intake-conflict');
        const epoch = withLedger(path, correctionEpoch);
        await observeReview(body, readTasks, scope);
        const measurement = await correction.prepare(attempt.binding);
        if (!measurement) throw fail(409, 'registered-preflight');
        const { fresh } = await observeReview(body, readTasks, scope);
        const releasedAt = clock();
        const { runner, fingerprint, repoId, expectedBytes, expectedSha256 } = registered;
        const release = correctionRelease({ ...attempt.binding, baseSha: scope.baseSha, runner, fingerprint, repoId,
          file: measurement.file, expectedBytes, expectedSha256, releasedAt, expiresAt: releasedAt + 300_000 });
        view = transactRegistered('reserve-registered', { queueId, release, measurement, epoch, fresh });
        outbox = view.attempt.registered;
      }
      const { release } = outbox;
      if (queueId !== outbox.queueId || !allowedRelease(release)) throw fail(409, 'registered-assignment-conflict');
      const findAssignment = consume => queue.withCorrectionBridge(scope.scopeId, release, consume);
      const assignment = findAssignment(row => row);
      if (!assignment && !outbox.assignmentId && (dispatch || reconcile) &&
          (view?.attempt ?? attempt).status === 'registered' && clock() < release.expiresAt) {
        const { fresh } = await observeReview(body, readTasks, scope);
        queue.releaseCorrection(scope.scopeId, release, fresh);
      }
      let evidence, fresh, rejected;
      if (!dispatch && attempt.status === 'registered' &&
          assignment?.approved && !assignment.retired && assignment.result?.status === 'verified') {
        const measure = () => correction.verify(attempt.binding, attempt.start);
        try {
          evidence = await measure();
          if (evidence) {
            ({ fresh } = await observeReview(body, readTasks, scope));
            if (!isDeepStrictEqual(evidence, await measure())) evidence = null;
          }
          rejected = !evidence;
        } catch (error) {
          evidence = null;
          rejected = error.retryable !== true;
        }
      }
      const synced = findAssignment(current => transactRegistered('sync-registered', {
        assignment: current, queueId, release, evidence, fresh, rejected,
      }));
      // The Runner may claim only after the review ledger durably records its exact assignment.
      if ((dispatch || reconcile) && synced.attempt.registered.state === 'queued') {
        queue.activateCorrectionBridge(scope.scopeId, release, synced.attempt.registered.assignmentId);
      }
      return synced;
    } finally {
      queue.close();
    }
  }
  function startRegisteredReconciliation(readTasks) {
    if (reconcileTimer) throw new Error('Registered review reconciliation is already running');
    async function reconcile() {
      // The correction epoch permits at most one active trial. Assigned reviews
      // without a reserved outbox never enter background dispatch.
      const scope = withLedger(path, db => {
        const row = db.prepare(`SELECT scope FROM intake
          WHERE json_extract(scope, '$.taskId') = ? AND json_extract(attempt, '$.status') = 'registered'
          LIMIT 1`).get(taskId);
        return row && JSON.parse(row.scope);
      });
      if (scope) {
        const { scopeId, baseSha, headSha } = scope;
        await runRegistered({ operation: 'reconcile-registered', scopeId, baseSha, headSha,
          attemptId: `correction:${scopeId}` }, readTasks);
      }
    }
    let inFlight;
    reconcileTimer = setInterval(() => {
      if (inFlight) return;
      inFlight = reconcile().catch(() => {
        // Leave the exact outbox available for the next tick or operator recovery.
      }).finally(() => { inFlight = undefined; });
    }, registeredReconcileIntervalMs).unref();
    return async () => {
      clearInterval(reconcileTimer);
      reconcileTimer = undefined;
      await inFlight;
    };
  }
  async function handle(req, { readTasks, reply, elevated, host }) {
    try {
      if (req.method !== 'POST') throw fail(405, 'method');
      if (req.headers['content-type'] !== 'application/json') throw fail(403, 'forbidden');
      if (elevated) {
        if (req.headers.origin !== undefined || req.headers['sec-fetch-site'] !== undefined ||
            !timingSafeEqual(expectedKey, Buffer.from(digest(req.headers.authorization ?? '')))) {
          throw fail(403, 'forbidden');
        }
      } else if (req.headers.origin !== `http://${host}` || req.headers['sec-fetch-site'] !== 'same-origin' ||
          req.headers['x-hub-review'] !== '1' || req.headers.authorization !== undefined) {
        throw fail(403, 'forbidden');
      }
      const body = await readBody(req);
      const operations = elevated ? operatorOperations : browserOperations;
      if (typeof body?.operation !== 'string' || !Object.hasOwn(operations, body.operation) ||
          !hasKeys(body, ['operation', 'taskId', 'baseSha', 'headSha', ...operations[body.operation]]) ||
          ![body.baseSha, body.headSha].every(value => typeof value === 'string' && sha.test(value)) ||
          body.baseSha === body.headSha ||
          (Object.hasOwn(body, 'scopeId') && (typeof body.scopeId !== 'string' || !/^[a-f0-9]{64}$/.test(body.scopeId))) ||
          (body.operation === 'submit' && !text(body.feedback, 2000))) throw fail(400, 'invalid-input');
      const supplement = body.operation === 'supplement' ? supplementOf(body.supplement) : undefined;
      if (body.taskId !== taskId) throw fail(404, 'task-unavailable');
      if (registeredOperations.has(body.operation)) return reply(200, JSON.stringify(await runRegistered(body, readTasks)));
      const observe = expected => observeReview(body, readTasks, expected);
      if (storedOperations.has(body.operation)) {
        const stored = withLedger(path, db => {
          const { scope } = readStored(db, body);
          return transact(db, scope, { ...body, operation: 'observe-correction' }, undefined, true, correction, clock());
        });
        let result;
        if (body.operation === 'finish-correction' && canFinish(stored.attempt.status)) {
          const measure = () => correction.verify(stored.attempt.binding, stored.attempt.start);
          let evidence;
          let observed;
          let retryable;
          try {
            evidence = await measure();
          } catch {
            // A failed local verification cannot be retried as an App outage.
          }
          if (evidence) {
            try {
              observed = await observe(stored.scope);
            } catch (error) {
              retryable = error.retryable === true;
            }
            if (observed) {
              try {
                if (!isDeepStrictEqual(evidence, await measure())) evidence = null;
              } catch {
                evidence = null;
              }
            }
          }
          result = { evidence, fresh: observed?.fresh, expiresAt: observed?.expiresAt, retryable };
        }
        const view = body.operation === 'observe-correction' || (body.operation === 'finish-correction' && !result)
          ? stored
          : withLedger(path, db => transact(db, stored.scope, body, undefined, true, correction, clock(), result));
        return reply(200, JSON.stringify(view));
      }
      let observed = await observe();
      let start;
      if (body.operation === 'start-correction') {
        if (correction?.repositoryId !== observed.scope.repositoryId) throw fail(403, 'correction-not-allowlisted');
        const binding = correctionBinding(observed.scope, { taskId, attemptId: body.attemptId });
        if (!binding) throw fail(409, 'stale-attempt');
        const epoch = withLedger(path, correctionEpoch);
        start = { epoch, measurement: await correction.prepare(binding) };
        observed = await observe();
      }
      const { scope, fresh, expiresAt } = observed;
      const view = withLedger(path, db => {
        const now = clock();
        if (!fresh(now)) throw fail(503, 'review-unavailable');
        return transact(db, scope, { ...body, expiresAt }, supplement, elevated, correction, now, start);
      });
      if (reconcileTimer && (body.operation === 'direct' || (supplement && !supplement.unresolved.length)) &&
          view.attempt?.status === 'assigned' && view.attempt.profile === CORRECTION_PROFILE) {
        const dispatched = await runRegistered({ ...body, operation: 'dispatch-registered',
          attemptId: view.attempt.attemptId }, readTasks);
        return reply(200, JSON.stringify(intakeView(dispatched, elevated)));
      }
      return reply(view.handoff ? 202 : 200, JSON.stringify(view));
    } catch (error) {
      return reply(error.status ?? 503, JSON.stringify({ error: error.status ? error.message : 'intake-unavailable' }));
    }
  }
  return { taskId, handle, ...(registered ? { checkReviewBridge, startRegisteredReconciliation } : {}) };
}
