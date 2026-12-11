import { createHash, timingSafeEqual } from 'node:crypto';
import { closeSync, lstatSync, openSync } from 'node:fs';
import { isAbsolute } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { isDeepStrictEqual } from 'node:util';
import { correctionRelease, CORRECTION_RELEASE_MAX_MS } from '../local-runner/git-contract.mjs';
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
};
const storedOperations = new Set(['finish-correction', 'observe-correction', 'abandon-correction']);
const runnerStates = new Map([
  ['pending', 'pending'], ['running', 'running'], ['expired-unstarted', 'expired-unstarted'],
  ['verification-failed', 'verification-failed'], ['verified', 'result-verified'], ['reconciled', 'reconciled'],
]);
const canFinish = status => status === 'running' || status === 'pending-verification';

function correctionEpoch(db) {
  const { started, busy } = db.prepare(`SELECT count(json_extract(attempt, '$.startedAt')) AS started,
    count(CASE WHEN json_extract(attempt, '$.status') IN ('running', 'pending-verification', 'needs-reconciliation', 'dispatch-pending', 'dispatched') THEN 1 END) AS busy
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
    if (attempt.dispatch && operation !== 'start-correction' && operation !== 'observe-correction') {
      throw fail(409, 'runner-evidence-required');
    }
    if (operation === 'start-correction' && attempt.dispatch) {
      if (!result?.registered || !['dispatch-pending', 'dispatched'].includes(attempt.status)) {
        throw fail(409, 'registered-dispatch-required');
      }
    } else if (operation === 'start-correction') {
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
      if (result.registered) {
        const release = correctionRelease({ ...result.registered, ...binding, file: measurement.file,
          releasedAt: now, expiresAt: Math.min(body.expiresAt, now + CORRECTION_RELEASE_MAX_MS) });
        attempt = { ...attempt, start: measurement, claimReceipt: claim.record.receipt,
          status: 'dispatch-pending', dispatch: { release } };
      } else {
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
    attempt: attempt?.dispatch ? { ...attempt,
      dispatch: { status: attempt.dispatch.receipt ? 'accepted' : 'pending' } } : attempt ?? null, ...(elevated ? { supplement: proposed ?? null } : {}), ...(handoff ? { handoff } : {}) };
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
    throw new Error('Expected a bounded Runner release adapter');
  }
  const target = registered && Object.freeze({
    runner: registered.runner, fingerprint: registered.fingerprint, repoId: registered.repoId,
    expectedBytes: registered.expectedBytes, expectedSha256: registered.expectedSha256,
  });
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
      const findTask = async () => (await readTasks()).tasks.find(task => task.id === taskId);
      const observe = async expected => {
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
      };
      if (storedOperations.has(body.operation)) {
        let runnerRelease;
        const stored = withLedger(path, db => {
          const row = db.prepare('SELECT scope, attempt FROM intake WHERE id = ?').get(body.scopeId);
          const scope = row && JSON.parse(row.scope);
          if (!scope || scope.taskId !== taskId || scope.baseSha !== body.baseSha || scope.headSha !== body.headSha) {
            throw fail(409, 'stale-attempt');
          }
          const view = transact(db, scope, { ...body, operation: 'observe-correction' }, undefined, true, correction, clock());
          if (body.operation === 'observe-correction' && typeof registered?.readCorrectionOutcome === 'function' &&
              view.attempt?.status === 'dispatched') {
            const { release, receipt } = JSON.parse(row.attempt).dispatch ?? {};
            if (release && receipt?.workId === scope.scopeId && receipt.runner === release.runner &&
                Object.keys(target).every(key => target[key] === release[key])) runnerRelease = release;
          }
          return view;
        });
        // Never hold the intake lock while consulting the separate Runner ledger.
        // A verified Runner result is not a decision to acknowledge the correction.
        if (runnerRelease) {
          let runnerState = 'unavailable';
          try {
            const result = registered.readCorrectionOutcome(body.scopeId, runnerRelease);
            runnerState = runnerStates.get(result?.status) ?? runnerState;
          } catch {
            // Missing, mismatched, revoked, and unavailable are not completion evidence.
          }
          return reply(200, JSON.stringify({ ...stored, runnerState }));
        }
        if (stored.attempt?.dispatch && body.operation !== 'observe-correction') {
          throw fail(409, 'runner-evidence-required');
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
        const before = observed.scope;
        const preflight = withLedger(path, db => {
          const row = db.prepare('SELECT attempt FROM intake WHERE id = ?').get(before.scopeId);
          const attempt = row?.attempt && JSON.parse(row.attempt);
          if (target && attempt?.attemptId === body.attemptId && attempt.dispatch) return null;
          return { epoch: correctionEpoch(db) };
        });
        start = preflight ? { ...preflight, measurement: await correction.prepare(binding), registered: target }
          : { registered: target };
        observed = await observe(before);
      }
      const { scope, fresh, expiresAt } = observed;
      const view = withLedger(path, db => {
        const now = clock();
        if (!fresh(now)) throw fail(503, 'review-unavailable');
        return transact(db, scope, { ...body, expiresAt }, supplement, elevated, correction, now, start);
      });
      if (target && body.operation === 'start-correction') {
        const sent = withLedger(path, db => {
          const row = db.prepare('SELECT attempt FROM intake WHERE id = ?').get(scope.scopeId);
          const attempt = row?.attempt && JSON.parse(row.attempt);
          const release = attempt?.dispatch?.release;
          if (attempt?.attemptId !== body.attemptId || !release ||
              !Object.keys(target).every(key => target[key] === release[key])) {
            throw fail(409, 'stale-dispatch');
          }
          if (attempt.status === 'dispatched') return attempt;
          const now = clock();
          if (attempt.status !== 'dispatch-pending' || !fresh(now) || now < release.releasedAt || now >= release.expiresAt) {
            throw fail(409, 'stale-dispatch');
          }
          const receipt = registered.releaseCorrection(scope.scopeId, release);
          if (!hasKeys(receipt, ['workId', 'runner']) || receipt.workId !== scope.scopeId ||
              receipt.runner !== release.runner) throw fail(503, 'invalid-dispatch-receipt');
          const accepted = { ...attempt, status: 'dispatched', dispatch: { release, receipt } };
          db.prepare('UPDATE intake SET attempt = ? WHERE id = ?')
            .run(JSON.stringify(accepted), scope.scopeId);
          return accepted;
        });
        return reply(202, JSON.stringify({ ...view, attempt: { ...sent, dispatch: { status: 'accepted' } } }));
      }
      return reply(view.handoff ? 202 : 200, JSON.stringify(view));
    } catch (error) {
      return reply(error.status ?? 503, JSON.stringify({ error: error.status ? error.message : 'intake-unavailable' }));
    }
  }
  return { taskId, handle };
}
