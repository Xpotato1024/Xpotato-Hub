import { createHash } from 'node:crypto';
import { closeSync, lstatSync, openSync } from 'node:fs';
import { isAbsolute, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { encodeResult, expectedAnswer, PROFILE, SCOPE, sumBrief } from '../apps/local-runner/protocol.mjs';
import { runOnce } from '../apps/local-runner/runner.mjs';
import { applyCorrection } from '../apps/review-acceptance-fixture/correction-queue.mjs';
import { smokeLocalGitHub } from './github-local-smoke.mjs';

const repository = 'Xpotato1024/hub-github-fixture';
const repositoryId = '1486670186';
const ownerId = '190472511';
const prId = '5686533516';
const prNumber = 1;
const taskId = 'github-fixture-pr-1';
const projectId = 'github-fixture';
const recipientId = 'fixture-correction-queue';
const applicationId = 0x48554246; // HUBF
const sha = /^[0-9a-f]{40}$/;
const id = /^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,127}$/;
const fail = reason => ({ status: 'fail', reason, mergeAuthorized: false });
const revisionId = (baseSha, headSha) => `pr-1:${baseSha}:${headSha}`;
const sameObservationScope = (left, right) =>
  left.installationId === right.installationId && left.patchSha256 === right.patchSha256;

function openLedger(path, initialize) {
  if (initialize) closeSync(openSync(path, 'wx', 0o600));
  if (!lstatSync(path).isFile()) throw new Error('Expected a regular fixture database');
  const db = new DatabaseSync(path);
  try {
    if (initialize) {
      db.exec(`BEGIN IMMEDIATE;
        CREATE TABLE handoffs (review_id TEXT PRIMARY KEY, correction TEXT NOT NULL, attempt TEXT NOT NULL) STRICT;
        PRAGMA application_id = ${applicationId};
        COMMIT;`);
    } else if (db.prepare('PRAGMA application_id').get().application_id !== applicationId) {
      throw new Error('Expected an initialized fixture database');
    }
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

function queueCorrection(db, baseSha, headSha, commandId, feedback, evidence) {
  const reviewId = revisionId(baseSha, headSha);
  const locator = { projectId, repositoryId, taskId };
  const current = { ...locator, prId, reviewId, reviewedRevision: 1, baseSha, headSha };
  // The preceding attempt is a synthetic submission reference for this observed revision.
  const review = { ...current, authorId: 'fixture-author',
    runId: `submission:${reviewId}`, resultId: `result:${reviewId}`, fence: 1 };
  const context = {
    actor: { role: 'human', id: 'local-owner', scope: current, correctionGrant: true },
    current, review, routePolicy: { mode: 'direct', version: 1, recipientId },
  };
  const command = { ...locator, operation: 'queue', requestId: reviewId,
    commandId, target: current, feedback, releaseTo: recipientId };

  try {
    const rows = db.prepare('SELECT review_id, correction, attempt FROM handoffs').all();
    const queue = rows.map(row => JSON.parse(row.correction));
    const prior = rows.find(row => row.review_id === reviewId);
    // #55 owns the revision, actor, explicit release and command replay checks.
    const { state, result } = applyCorrection(queue, context, command);
    const attempt = prior ? JSON.parse(prior.attempt) : {
      ...current, repository, prNumber, attemptId: `correction:${reviewId}`, previousAttemptId: review.runId,
      fence: review.fence + 1, assignedTo: recipientId, status: 'assigned', executionStarted: false,
    };
    if (attempt.correctionEvidence && !sameObservationScope(attempt.correctionEvidence, evidence)) {
      return fail('handoff-evidence-changed');
    }
    if (!attempt.correctionEvidence) {
      attempt.correctionEvidence = evidence;
      if (prior) db.prepare('UPDATE handoffs SET attempt = ? WHERE review_id = ?').run(JSON.stringify(attempt), reviewId);
      else db.prepare('INSERT INTO handoffs VALUES (?, ?, ?)')
        .run(reviewId, JSON.stringify(state.at(-1)), JSON.stringify(attempt));
    }
    return { status: 'pass', mergeAuthorized: false, replay: Boolean(prior), release: result.releaseReceipt, attempt };
  } catch (error) {
    if (['review or request ID conflict', 'command ID conflict', 'request unavailable'].includes(error.message)) {
      return fail('handoff-conflict');
    }
    throw error;
  }
}

// All Runner requests and its outbox stay in this transaction. The fixed
// arithmetic worker has no I/O, so an interrupted transaction can run again.
async function completeFixtureAttempt(db, reviewId, evidence, clock) {
  const row = db.prepare('SELECT attempt FROM handoffs WHERE review_id = ?').get(reviewId);
  if (!row) return fail('handoff-unavailable');
  const attempt = JSON.parse(row.attempt);
  if (!attempt.correctionEvidence) return fail('handoff-evidence-required');
  if (!sameObservationScope(attempt.correctionEvidence, evidence)) return fail('handoff-evidence-changed');
  const reply = (receipt, replay) => ({ status: 'pass', mergeAuthorized: false, replay, receipt });
  if (attempt.receipt) return reply(attempt.receipt, true);

  const brief = sumBrief('17, 25');
  const runnerAttemptId = 'fixture-' + createHash('sha256').update(attempt.attemptId).digest('hex').slice(0, 48);
  let startedAt;
  let receipt;
  const request = (operation, body) => {
    if (operation === 'claim') {
      return {
        workId: taskId, attemptId: runnerAttemptId, profile: PROFILE, scope: SCOPE, brief, startedAt: null,
        receipt: { status: 'claimed', requestId: runnerAttemptId, expectedRevision: 0, revision: 1 },
      };
    }
    if (body.workId !== taskId || body.attemptId !== runnerAttemptId) throw new Error('Unexpected fixture attempt');
    if (operation === 'start') {
      startedAt = clock();
      return { startedAt };
    }
    if (operation !== 'result' || startedAt === undefined) throw new Error('Unexpected fixture runner operation');
    const completedAt = clock();
    const result = JSON.parse(encodeResult(body.result, brief));
    receipt = {
      taskId, attemptId: attempt.attemptId, runnerAttemptId, fence: attempt.fence, profile: 'fixture-arithmetic',
      startedAt, completedAt, result, evidence,
    };
    return { workId: taskId, attemptId: runnerAttemptId, completedAt };
  };
  const outbox = { pending: () => [], reserveStart: () => true, save() {}, ack() {} };
  const outcome = await runOnce(request, outbox, task => ({
    status: 'completed', answer: expectedAnswer(task.brief),
  }));
  if (outcome.state !== 'returned' || !receipt) throw new Error('Fixture completion unavailable');
  const completed = { ...attempt, status: 'completed', executionStarted: true, receipt };
  db.prepare('UPDATE handoffs SET attempt = ? WHERE review_id = ?').run(JSON.stringify(completed), reviewId);
  return reply(receipt, false);
}

const usage = [
  'node scripts/github-fixture-handoff.mjs read BASE_SHA HEAD_SHA',
  'node scripts/github-fixture-handoff.mjs init ABSOLUTE_FIXTURE_DB',
  'node scripts/github-fixture-handoff.mjs inspect ABSOLUTE_FIXTURE_DB',
  'node scripts/github-fixture-handoff.mjs request-changes ABSOLUTE_FIXTURE_DB BASE_SHA HEAD_SHA COMMAND_ID FEEDBACK',
  'node scripts/github-fixture-handoff.mjs run-next ABSOLUTE_FIXTURE_DB BASE_SHA HEAD_SHA',
].join('\n');

export async function runFixtureHandoff(args, { env = process.env, fetchImpl, clock = Date.now } = {}) {
  const [operation, ...positionals] = args;
  const arity = { read: 2, init: 1, inspect: 1, 'request-changes': 5, 'run-next': 3 };
  if (!Object.hasOwn(arity, operation) || positionals.length !== arity[operation]) return fail('usage');
  const [path] = positionals;
  if (operation !== 'read' && !isAbsolute(path)) return fail('usage');

  let evidence;
  if (['read', 'request-changes', 'run-next'].includes(operation)) {
    const [baseSha, headSha, commandId, feedback] = operation === 'read' ? positionals : positionals.slice(1);
    if (!sha.test(baseSha) || !sha.test(headSha) || baseSha === headSha ||
        (operation === 'request-changes' && (!id.test(commandId) || !feedback.trim() || feedback.length > 2000))) {
      return fail('usage');
    }
    if (env.HUB_GITHUB_REPOSITORY_ID !== repositoryId || env.HUB_GITHUB_OWNER_ID !== ownerId) return fail('configuration');
    const observation = await smokeLocalGitHub([
      repository, String(prNumber), baseSha, headSha, 'integration-marker.txt', '--expected-visibility=public',
    ], { env, fetchImpl, clock, taskId, expectedOpenPullId: Number(prId), requireSinglePatch: true });
    // The strict smoke verdict remains intact. Correction uses the exact
    // observation, including the policy verdict, without treating it as a permit.
    const handoffEligible = observation.ci === 'observed' &&
      observation.pull?.state === 'open' && observation.patch === 'observed';
    evidence = { ...observation, handoffEligible };
    if (operation === 'read' || !handoffEligible) {
      return evidence.status === 'pass' && !handoffEligible ? { ...evidence, ...fail('ci-not-observed') } : evidence;
    }
  }

  let db;
  try {
    db = openLedger(path, operation === 'init');
    if (operation === 'init') return { status: 'pass', initialized: true, mergeAuthorized: false };
    if (operation === 'inspect') {
      const attempts = db.prepare('SELECT attempt FROM handoffs ORDER BY review_id').all()
        .map(row => JSON.parse(row.attempt));
      return { status: 'pass', attempts, mergeAuthorized: false };
    }
    db.exec('PRAGMA busy_timeout = 5000; BEGIN IMMEDIATE;');
    try {
      const currentTime = clock();
      const result = currentTime < evidence.observedAt || currentTime >= evidence.expiresAt
        ? { ...evidence, ...fail('stale-ci'), handoffEligible: false }
        : operation === 'run-next'
          ? await completeFixtureAttempt(db, revisionId(positionals[1], positionals[2]), evidence, clock)
          : queueCorrection(db, ...positionals.slice(1), evidence);
      db.exec('COMMIT');
      return result;
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  } catch {
    return fail('fixture-ledger-unavailable');
  } finally {
    db?.close();
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const result = await runFixtureHandoff(process.argv.slice(2));
  if (result.reason === 'usage') process.stderr.write(usage + '\n');
  process.stdout.write(JSON.stringify(result) + '\n');
  process.exitCode = result.status === 'pass' ? 0 : ['usage', 'configuration'].includes(result.reason) ? 2 : 1;
}
