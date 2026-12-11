import { createHash, timingSafeEqual } from 'node:crypto';
import { closeSync, lstatSync, openSync } from 'node:fs';
import { isAbsolute } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { isDeepStrictEqual } from 'node:util';
import { CORRECTION_RELEASE_MAX_MS, correctionIsFresh, correctionRelease,
  encodeCorrectionResult } from '../local-runner/git-contract.mjs';
import { expectedAnswer, sumBrief } from '../local-runner/protocol.mjs';
import { applyCorrection } from '../review-acceptance-fixture/correction-queue.mjs';
import { decideWorkClaim } from '../../packages/hub-contracts/work-claim.ts';
import { localReviewPullNumber } from '../../public/model.mjs';
import { correctionBinding, sameCorrectionBinding } from './correction-revision.mjs';
import { projectSourceCorrectionResult } from './source-correction-result.mjs';
import { CORRECTION_PROFILE } from './supervised-correction.mjs';

const applicationId = 0x48554249; // HUBI
const recipient = 'local-correction-fixture';
const operator = 'local-context-operator';
const localOwner = 'local-owner';
const submissionAuthor = 'pr-submission';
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

// For the owner-wired Runner queue. Read the committed pending dispatch without
// taking the intake write lock while the Runner transaction is open.
export function createCanonicalIntakeDispatchReader(path) {
  return workId => {
    if (typeof workId !== 'string' || !/^[a-f0-9]{64}$/u.test(workId)) return null;
    try {
      if (!isAbsolute(path) || !lstatSync(path).isFile()) return null;
      const db = new DatabaseSync(path, { readOnly: true });
      try {
        if (db.prepare('PRAGMA application_id').get().application_id !== applicationId) return null;
        const table = db.prepare("PRAGMA main.table_list('intake')").get();
        if (table?.type !== 'table' || table.strict !== 1 || table.ncol !== 5) return null;
        const columns = db.prepare("PRAGMA main.table_xinfo('intake')").all()
          .map(({ name, type, notnull, pk, hidden }) => [name, type, notnull, pk, hidden]);
        if (!isDeepStrictEqual(columns, [
          ['id', 'TEXT', 1, 1, 0], ['scope', 'TEXT', 1, 0, 0], ['entry', 'TEXT', 1, 0, 0],
          ['supplement', 'TEXT', 0, 0, 0], ['attempt', 'TEXT', 0, 0, 0],
        ])) return null;
        const row = db.prepare('SELECT scope, attempt FROM main.intake WHERE id = ?').get(workId);
        if (!row?.attempt) return null;
        const scope = JSON.parse(row.scope);
        const attempt = JSON.parse(row.attempt);
        if (scope?.scopeId !== workId || attempt?.status !== 'dispatch-pending' ||
            attempt.profile !== CORRECTION_PROFILE || !hasKeys(attempt.dispatch, ['release'])) return null;
        const release = correctionRelease(attempt.dispatch.release);
        const binding = correctionBinding(scope, attempt);
        if (!sameCorrectionBinding(attempt.binding, binding) || !sameCorrectionBinding(release, binding)) return null;
        return { workId, release };
      } finally {
        db.close();
      }
    } catch {
      return null;
    }
  };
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
  inspect: [], submit: ['scopeId', 'feedback'], supplement: ['scopeId', 'supplement'], run: ['scopeId'],
  'start-correction': ['scopeId', 'attemptId'], 'finish-correction': ['scopeId', 'attemptId'],
  'observe-correction': ['scopeId', 'attemptId'], 'abandon-correction': ['scopeId', 'attemptId'],
};
const storedOperations = new Set(['finish-correction', 'observe-correction', 'abandon-correction']);
const canFinish = status => status === 'running' || status === 'pending-verification';
const runnerStates = new Map([
  ['pending', 'pending'], ['running', 'running'], ['expired-unstarted', 'expired-unstarted'],
  ['verification-failed', 'verification-failed'], ['verified', 'result-verified'], ['reconciled', 'reconciled'],
]);
const terminalRunnerStates = new Set(['verified', 'verification-failed', 'expired-unstarted', 'reconciled']);

function publicAttempt(attempt) {
  if (!attempt) return null;
  const projected = { ...attempt };
  if (attempt.receipt) {
    projected.receipt = { ...attempt.receipt };
    delete projected.receipt.diffArtifact;
    delete projected.receipt.diffSha256;
  }
  if (attempt.unpromotedEvidence) {
    projected.unpromotedEvidence = { ...attempt.unpromotedEvidence };
    delete projected.unpromotedEvidence.diffArtifact;
    delete projected.unpromotedEvidence.diffSha256;
  }
  if (!attempt.dispatch) return projected;
  const { receipt, terminal } = attempt.dispatch;
  const workId = /^correction:([a-f0-9]{64})$/.exec(attempt.attemptId ?? '')?.[1];
  const outcome = attempt.status === 'dispatch-terminal' && workId && attempt.binding?.attemptId === attempt.attemptId &&
    attempt.binding.taskId === attempt.taskId &&
    attempt.dispatch.release && sameCorrectionBinding(attempt.binding, attempt.dispatch.release) &&
    hasTerminalRunnerEvidence(terminal, attempt.dispatch, workId) ? terminal.status : undefined;
  return { ...projected, dispatch: { status: receipt ? 'accepted' : outcome === 'expired-unissued' ? outcome : 'pending',
    ...(outcome ? { outcome } : {}) } };
}

function matchesDispatchReceipt(receipt, workId, release) {
  return hasKeys(receipt, ['workId', 'runner']) && receipt.workId === workId && receipt.runner === release.runner;
}

function hasTerminalRunnerEvidence(outcome, dispatch, workId) {
  const { release, receipt } = dispatch;
  if (outcome?.workId !== workId || !isDeepStrictEqual(outcome.release, release)) return false;
  if (outcome.status === 'expired-unissued') return !receipt && !outcome.receipt && !outcome.attemptId;
  if (!terminalRunnerStates.has(outcome.status) || !text(outcome.attemptId, 100) ||
      !matchesDispatchReceipt(outcome.receipt, workId, release) ||
      (receipt && !isDeepStrictEqual(receipt, outcome.receipt))) return false;
  if (outcome.status !== 'verified' && outcome.status !== 'verification-failed') return true;
  try {
    return outcome.result?.status === outcome.status && Number.isSafeInteger(outcome.startedAt) &&
      correctionIsFresh(release, outcome.startedAt) && Number.isSafeInteger(outcome.completedAt) &&
      outcome.completedAt >= outcome.startedAt && Boolean(encodeCorrectionResult(outcome.result, release));
  } catch {
    return false;
  }
}

// Authenticate the in-process handoff without making the stored release a reusable capability.
const intakeDispatches = new WeakMap();

export function consumeIntakeDispatch(workId, release) {
  return intakeDispatches.get(release) === workId && intakeDispatches.delete(release);
}

function dispatchRelease(attempt, scope, target) {
  const value = attempt?.dispatch?.release;
  if (!value || !target || !sameCorrectionBinding(value, correctionBinding(scope, attempt)) ||
      !Object.keys(target).every(key => target[key] === value[key])) throw fail(409, 'stale-dispatch');
  const release = Object.freeze(correctionRelease(value));
  intakeDispatches.set(release, scope.scopeId);
  return release;
}

function correctionEpoch(db) {
  const { started, busy } = db.prepare(`SELECT count(CASE WHEN
      json_extract(attempt, '$.startedAt') IS NOT NULL OR json_extract(attempt, '$.dispatch') IS NOT NULL
      THEN 1 END) AS started,
    count(CASE WHEN json_extract(attempt, '$.status') IN
      ('running', 'pending-verification', 'needs-reconciliation', 'dispatch-pending', 'dispatched') THEN 1 END) AS busy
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

function transact(db, scope, body, supplement, elevated, correction, now, result, humanPersonId) {
  const { operation, feedback } = body;
  const { scopeId, projectId, repositoryId, taskId, prId, baseSha, headSha } = scope;
  const locator = { projectId, repositoryId, taskId, requestId: scopeId };
  const current = { projectId, repositoryId, taskId, prId, baseSha, headSha, reviewId: scopeId, reviewedRevision: 1 };
  const review = { ...current, runId: `submission:${scopeId}`, resultId: `review:${scopeId}`, authorId: submissionAuthor, fence: 1 };
  const context = {
    current, review, actor: { id: humanPersonId ?? (elevated ? operator : localOwner), role: humanPersonId || !elevated ? 'human' : 'resident',
      scope: current, correctionGrant: true },
    routePolicy: { mode: 'mediated', version: 1, recipientId: recipient, residentId: operator },
  };
  const row = db.prepare('SELECT scope, entry, supplement, attempt FROM intake WHERE id = ?').get(scopeId);
  const storedScope = row ? JSON.parse(row.scope) : scope;
  let entry = row && JSON.parse(row.entry);
  let attempt = row?.attempt && JSON.parse(row.attempt);
  let proposed = row?.supplement && JSON.parse(row.supplement);
  const acknowledge = () => {
    const assignment = { ...locator, target: current, id: attempt.attemptId, recipientId: recipient,
      releaseCommandId: entry.releaseReceipt.commandId, runnerId: recipient,
      workerId: recipient, hostId: 'local', executionAllowed: true };
    const activeRun = { ...locator, ...assignment, runId: attempt.attemptId, assignmentId: assignment.id,
      status: 'active', fence: attempt.fence };
    entry = apply([entry], {
      ...context, assignment, activeRun, actor: { ...context.actor, id: recipient, role: 'runner' },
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
  } else if (operation === 'start-correction' || storedOperations.has(operation)) {
    if (correction?.repositoryId !== repositoryId) throw fail(403, 'correction-not-allowlisted');
    if (!attempt || attempt.attemptId !== body.attemptId) throw fail(409, 'stale-attempt');
    if (proposed?.unresolved.length) throw fail(409, 'unresolved-input');
    const binding = correctionBinding(scope, attempt);
    if (attempt.profile !== CORRECTION_PROFILE || !sameCorrectionBinding(attempt.binding, binding)) {
      throw fail(409, 'stale-attempt');
    }
    if (attempt.dispatch) {
      if (operation === 'start-correction') dispatchRelease(attempt, scope, result.registered);
      else if (operation !== 'observe-correction') throw fail(409, 'runner-evidence-required');
    } else if (operation === 'start-correction') {
      if (attempt.status !== 'assigned' || entry.state !== 'released') throw fail(409, 'intake-conflict');
      if (correctionEpoch(db) !== result.epoch || !result.measurement) throw fail(409, 'checkout-preflight');
      const { measurement } = result;
      if (result.registered) {
        let release = correctionRelease({ ...result.registered, ...binding, file: measurement.file,
          releasedAt: now, expiresAt: Math.min(body.expiresAt, now + CORRECTION_RELEASE_MAX_MS) });
        if (result.preflightCorrection) {
          const expiresAt = result.preflightCorrection(scopeId, Object.freeze(release));
          if (!Number.isSafeInteger(expiresAt) || expiresAt <= now || expiresAt > release.expiresAt) {
            throw fail(403, 'invalid-dispatch-window');
          }
          release = correctionRelease({ ...release, expiresAt });
        }
        attempt = { ...attempt, status: 'dispatch-pending', dispatch: { release } };
      } else {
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
      }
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

  return { scope: storedScope, state: entry?.state ?? 'empty', original: entry?.request.feedback ?? null,
    attempt: publicAttempt(attempt), ...(elevated ? { supplement: proposed ?? null } : {}), ...(handoff ? { handoff } : {}) };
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

export function createReviewIntake({ path, operatorKey, taskId, readReview, reviewRepo, clock = Date.now, correction, registered }) {
  if (typeof path !== 'string' || !isAbsolute(path) || !/^[a-f0-9]{64}$/.test(operatorKey ?? '') ||
      !/^[a-z0-9][a-z0-9-]{1,79}$/.test(taskId ?? '') || typeof readReview !== 'function') {
    throw new Error('レビュー受付の DB・運用者キー・対象タスク・読み取り設定を確認してください');
  }
  const expectedKey = Buffer.from(digest(`Bearer ${operatorKey}`));
  if (registered && (!correction || typeof registered.releaseCorrection !== 'function')) {
    throw new Error('Expected a registered correction release adapter');
  }
  // Legacy injected fixtures have no held grant. The held adapter always supplies this check.
  const preflightCorrection = registered?.preflightCorrection?.bind(registered);
  const target = registered && {
    runner: registered.runner, fingerprint: registered.fingerprint, repoId: registered.repoId,
    expectedBytes: registered.expectedBytes, expectedSha256: registered.expectedSha256,
  };
  async function handle(req, { readTasks, reply, elevated, host, authorize, verifyHumanFeedback, humanPersonId, humanProof, isReady }) {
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
      if (elevated && body.operation === 'submit' && (!authorize || !verifyHumanFeedback)) throw fail(403, 'forbidden');
      const supplement = body.operation === 'supplement' ? supplementOf(body.supplement) : undefined;
      if (body.taskId !== taskId) throw fail(404, 'task-unavailable');
      const findTask = async () => (await readTasks()).tasks.find(task => task.id === taskId);
      const taskIdentity = ({ id, project, sourceUrl, owner }) => Object.freeze({ id, project, sourceUrl, owner });
      let authorizedTask;
      if (authorize !== undefined) {
        const task = await findTask();
        if (localReviewPullNumber(task?.sourceUrl, reviewRepo) === null) throw fail(404, 'task-unavailable');
        authorizedTask = taskIdentity(task);
        const action = Object.freeze({
          operation: body.operation, task: authorizedTask, baseSha: body.baseSha, headSha: body.headSha,
          scopeId: body.scopeId, attemptId: body.attemptId,
          ...(supplement ? { supplementDigest: digest(supplement) } : {}),
          ...(body.operation === 'submit' ? { feedbackDigest: digest(body.feedback) } : {}),
        });
        if (!isReady()) throw fail(503, 'intake-unavailable');
        let allowed;
        try { allowed = await authorize(action); } catch { throw fail(403, 'forbidden'); }
        if (allowed !== true) throw fail(403, 'forbidden');
      }
      const revalidateTask = async () => {
        const task = await findTask();
        if (authorizedTask && (!task || !isDeepStrictEqual(taskIdentity(task), authorizedTask))) {
          throw fail(409, 'stale-review');
        }
        if (isReady && !isReady()) throw fail(503, 'intake-unavailable');
        return task;
      };
      const observe = async expected => {
        const task = await revalidateTask();
        const number = localReviewPullNumber(task?.sourceUrl, reviewRepo);
        if (number === null) throw fail(404, 'task-unavailable');
        if (expected && (number !== expected.number || `project:${digest(task.project)}` !== expected.projectId)) {
          throw fail(409, 'stale-review');
        }
        const observed = await readReview(number, undefined, expected);
        const latest = await revalidateTask();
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
      };
      if (storedOperations.has(body.operation)) {
        if (authorizedTask) await revalidateTask();
        const { stored, dispatch, canonicalAttempt } = withLedger(path, db => {
          const row = db.prepare('SELECT scope, attempt FROM intake WHERE id = ?').get(body.scopeId);
          const scope = row && JSON.parse(row.scope);
          if (!scope || scope.taskId !== taskId || scope.baseSha !== body.baseSha || scope.headSha !== body.headSha) {
            throw fail(409, 'stale-attempt');
          }
          if (authorizedTask && (scope.repository !== reviewRepo ||
              scope.number !== localReviewPullNumber(authorizedTask.sourceUrl, reviewRepo) ||
              scope.projectId !== `project:${digest(authorizedTask.project)}`)) throw fail(409, 'stale-review');
          const stored = transact(db, scope, { ...body, operation: 'observe-correction' }, undefined, true, correction, clock());
          const canonicalAttempt = row.attempt ? JSON.parse(row.attempt) : null;
          return { stored, canonicalAttempt, dispatch: stored.attempt?.dispatch && canonicalAttempt?.dispatch };
        });
        if (dispatch) {
          const viewWithOutcome = (view, outcome) => ({
            ...view, runnerState: view.attempt?.dispatch?.outcome === outcome?.status
              ? runnerStates.get(outcome.status) ?? outcome.status : 'unavailable',
          });
          if (dispatch.terminal) return reply(200, JSON.stringify(viewWithOutcome(stored, dispatch.terminal)));
          let outcome;
          // Consult the separate Runner ledger after releasing the intake transaction.
          try {
            const release = dispatchRelease({ ...stored.attempt, dispatch }, stored.scope, target);
            outcome = await registered.readCorrectionOutcome?.(body.scopeId, release);
          } catch {
            // Missing, mismatched, revoked, and unavailable results cannot advance intake.
          }
          if (authorizedTask) await revalidateTask();
          const release = dispatch.release;
          const terminalEvidence = hasTerminalRunnerEvidence(outcome, dispatch, body.scopeId);
          const view = withLedger(path, db => {
            const row = db.prepare('SELECT attempt FROM intake WHERE id = ?').get(body.scopeId);
            const attempt = row?.attempt && JSON.parse(row.attempt);
            if (!attempt || !isDeepStrictEqual(attempt, { ...stored.attempt, dispatch })) {
              // Another operation may already have recorded the immutable terminal evidence.
              if (attempt?.dispatch?.terminal && isDeepStrictEqual(attempt.dispatch.release, release) &&
                  attempt.attemptId === stored.attempt.attemptId && attempt.fence === stored.attempt.fence) {
                return viewWithOutcome({ ...stored, attempt: publicAttempt(attempt) }, attempt.dispatch.terminal);
              }
              throw fail(409, 'stale-dispatch');
            }
            if (terminalEvidence && (outcome.status !== 'expired-unissued' || clock() >= release.expiresAt)) {
              const terminal = { ...attempt, status: 'dispatch-terminal', dispatch: {
                ...dispatch, ...(outcome.receipt ? { receipt: outcome.receipt } : {}), terminal: outcome,
              } };
              db.prepare('UPDATE intake SET attempt = ? WHERE id = ?').run(JSON.stringify(terminal), body.scopeId);
              return viewWithOutcome({ ...stored, attempt: publicAttempt(terminal) }, outcome);
            }
            if (body.operation !== 'observe-correction') throw fail(409, 'runner-evidence-required');
            const runnerState = ['pending', 'running'].includes(outcome?.status) ? outcome.status : 'unavailable';
            return { ...stored, runnerState };
          });
          return reply(200, JSON.stringify(view));
        }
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
          if (authorizedTask) await revalidateTask();
        }
        const view = body.operation === 'observe-correction' || (body.operation === 'finish-correction' && !result)
          ? stored
          : withLedger(path, db => transact(db, stored.scope, body, undefined, true, correction, clock(), result));
        if (body.operation === 'observe-correction' && canonicalAttempt?.receipt?.diffArtifact && view.attempt?.receipt) {
          const artifact = projectSourceCorrectionResult(view.scope, canonicalAttempt);
          const observed = artifact && await observe(stored.scope).catch(() => null);
          // Recheck the exact stored attempt after the live read outside the ledger lock.
          if (observed && withLedger(path, db => {
            const row = db.prepare('SELECT scope, attempt FROM intake WHERE id = ?').get(body.scopeId);
            return observed.fresh(clock()) && isDeepStrictEqual(observed.scope, stored.scope) &&
              row && isDeepStrictEqual(JSON.parse(row.scope), stored.scope) &&
              isDeepStrictEqual(JSON.parse(row.attempt), canonicalAttempt);
          })) {
            view.attempt = { ...view.attempt, receipt: { ...view.attempt.receipt,
              diffArtifact: artifact, diffSha256: artifact.sha256 } };
          }
        }
        return reply(200, JSON.stringify(view));
      }
      let observed = await observe();
      let humanAttestation;
      if (elevated && body.operation === 'submit') {
        if (typeof humanPersonId !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,127}$/.test(humanPersonId) ||
            [localOwner, operator, recipient, submissionAuthor].includes(humanPersonId) || !text(humanProof, 2000)) throw fail(403, 'forbidden');
        const offer = Object.freeze({ ...observed.scope, feedbackDigest: digest(body.feedback), personId: humanPersonId, proof: humanProof });
        try { humanAttestation = structuredClone(await verifyHumanFeedback(offer)); } catch { throw fail(403, 'forbidden'); }
        const now = clock();
        if (!hasKeys(humanAttestation, ['scope', 'feedbackDigest', 'sourceId', 'personId', 'kind', 'observedAt', 'expiresAt']) ||
            !isDeepStrictEqual(humanAttestation.scope, observed.scope) || humanAttestation.feedbackDigest !== offer.feedbackDigest ||
            !text(humanAttestation.sourceId, 500) || humanAttestation.personId !== humanPersonId || humanAttestation.kind !== 'human' ||
            !Number.isSafeInteger(humanAttestation.observedAt) || !Number.isSafeInteger(humanAttestation.expiresAt) ||
            humanAttestation.observedAt > now || humanAttestation.expiresAt <= now ||
            humanAttestation.expiresAt <= humanAttestation.observedAt) throw fail(403, 'forbidden');
        // Preserve the validated attestation across the awaited review reread.
        // The current intake schema stores the signer, but has no provenance field for sourceId.
        humanAttestation = { scope: { ...observed.scope }, feedbackDigest: humanAttestation.feedbackDigest,
          sourceId: humanAttestation.sourceId, personId: humanAttestation.personId,
          observedAt: humanAttestation.observedAt, expiresAt: humanAttestation.expiresAt };
        observed = await observe(observed.scope);
      }
      let start;
      if (body.operation === 'start-correction') {
        if (correction?.repositoryId !== observed.scope.repositoryId) throw fail(403, 'correction-not-allowlisted');
        const binding = correctionBinding(observed.scope, { taskId, attemptId: body.attemptId });
        if (!binding) throw fail(409, 'stale-attempt');
        const before = observed.scope;
        const epoch = withLedger(path, db => {
          const row = db.prepare('SELECT attempt FROM intake WHERE id = ?').get(before.scopeId);
          const attempt = row && JSON.parse(row.attempt);
          if (attempt?.attemptId === body.attemptId && attempt.dispatch) return null;
          return correctionEpoch(db);
        });
        start = { epoch, registered: target, preflightCorrection };
        if (epoch !== null) start.measurement = await correction.prepare(binding);
        observed = await observe(before);
      }
      const { scope, fresh, expiresAt } = observed;
      const view = withLedger(path, db => {
        const now = clock();
        if (!fresh(now)) throw fail(503, 'review-unavailable');
        if (humanAttestation && (now < humanAttestation.observedAt || now >= humanAttestation.expiresAt ||
            !isDeepStrictEqual(scope, humanAttestation.scope))) throw fail(403, 'forbidden');
        return transact(db, scope, { ...body, expiresAt }, supplement, elevated, correction, now, start, humanAttestation?.personId);
      });
      if (target && body.operation === 'start-correction') {
        if (view.attempt.status === 'dispatch-terminal') return reply(200, JSON.stringify(view));
        // Persist the release before queueing it. A lost receipt leaves the same release ready to replay.
        const accepted = withLedger(path, db => {
          const row = db.prepare('SELECT attempt FROM intake WHERE id = ?').get(scope.scopeId);
          const attempt = row && JSON.parse(row.attempt);
          const release = dispatchRelease(attempt, scope, target);
          const now = clock();
          if (attempt.attemptId !== body.attemptId || !['dispatch-pending', 'dispatched'].includes(attempt.status) ||
              !fresh(now) || !correctionIsFresh(release, now)) throw fail(409, 'stale-dispatch');
          const receipt = registered.releaseCorrection(scope.scopeId, release);
          if (!matchesDispatchReceipt(receipt, scope.scopeId, release)) throw fail(503, 'invalid-dispatch-receipt');
          if (attempt.status === 'dispatched') return publicAttempt(attempt);
          const sent = { ...attempt, status: 'dispatched', dispatch: { release, receipt } };
          db.prepare('UPDATE intake SET attempt = ? WHERE id = ?').run(JSON.stringify(sent), scope.scopeId);
          return publicAttempt(sent);
        });
        return reply(202, JSON.stringify({ ...view, attempt: accepted }));
      }
      return reply(view.handoff ? 202 : 200, JSON.stringify(view));
    } catch (error) {
      return reply(error.status ?? 503, JSON.stringify({ error: error.status ? error.message : 'intake-unavailable' }));
    }
  }
  return { taskId, handle };
}
