import { closeSync, lstatSync, openSync } from 'node:fs';
import { isAbsolute, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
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

function dispatch(db, baseSha, headSha, commandId, feedback, evidence, clock) {
  const reviewId = `pr-1:${baseSha}:${headSha}`;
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

  db.exec('PRAGMA busy_timeout = 5000; BEGIN IMMEDIATE;');
  try {
    if (clock() >= evidence.expiresAt) {
      db.exec('ROLLBACK');
      return { ...evidence, status: 'fail', reason: 'stale-ci', handoffEligible: false };
    }
    const rows = db.prepare('SELECT review_id, correction, attempt FROM handoffs').all();
    const queue = rows.map(row => JSON.parse(row.correction));
    const prior = rows.find(row => row.review_id === reviewId);
    // #55 owns the revision, actor, explicit release and command replay checks.
    const { state, result } = applyCorrection(queue, context, command);
    const attempt = prior ? JSON.parse(prior.attempt) : {
      ...current, repository, prNumber, attemptId: `correction:${reviewId}`, previousAttemptId: review.runId,
      fence: review.fence + 1, assignedTo: recipientId, status: 'assigned', executionStarted: false,
    };
    if (!prior) db.prepare('INSERT INTO handoffs VALUES (?, ?, ?)')
      .run(reviewId, JSON.stringify(state.at(-1)), JSON.stringify(attempt));
    db.exec('COMMIT');
    return { ...evidence, replay: Boolean(prior), release: result.releaseReceipt, attempt };
  } catch (error) {
    db.exec('ROLLBACK');
    if (['review or request ID conflict', 'command ID conflict', 'request unavailable'].includes(error.message)) {
      return fail('handoff-conflict');
    }
    throw error;
  }
}

const usage = [
  'node scripts/github-fixture-handoff.mjs read BASE_SHA HEAD_SHA',
  'node scripts/github-fixture-handoff.mjs init ABSOLUTE_FIXTURE_DB',
  'node scripts/github-fixture-handoff.mjs inspect ABSOLUTE_FIXTURE_DB',
  'node scripts/github-fixture-handoff.mjs request-changes ABSOLUTE_FIXTURE_DB BASE_SHA HEAD_SHA COMMAND_ID FEEDBACK',
].join('\n');

export async function runFixtureHandoff(args, { env = process.env, fetchImpl, clock = Date.now } = {}) {
  const [operation, ...positionals] = args;
  const arity = { read: 2, init: 1, inspect: 1, 'request-changes': 5 };
  if (!Object.hasOwn(arity, operation) || positionals.length !== arity[operation]) return fail('usage');
  const [path] = positionals;
  if (operation !== 'read' && !isAbsolute(path)) return fail('usage');

  let evidence;
  if (operation === 'read' || operation === 'request-changes') {
    const [baseSha, headSha, commandId, feedback] = operation === 'read' ? positionals : positionals.slice(1);
    if (!sha.test(baseSha) || !sha.test(headSha) || baseSha === headSha ||
        (operation === 'request-changes' && (!id.test(commandId) || !feedback.trim() || feedback.length > 2000))) {
      return fail('usage');
    }
    if (env.HUB_GITHUB_REPOSITORY_ID !== repositoryId || env.HUB_GITHUB_OWNER_ID !== ownerId) return fail('configuration');
    const observation = await smokeLocalGitHub([
      repository, String(prNumber), baseSha, headSha, 'integration-marker.txt', '--expected-visibility=public',
    ], { env, fetchImpl, clock, taskId, expectedOpenPullId: Number(prId), requireSinglePatch: true });
    evidence = { ...observation, handoffEligible: observation.status === 'pass' };
    if (operation === 'read' || evidence.status !== 'pass') return evidence;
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
    return dispatch(db, ...positionals.slice(1), evidence, clock);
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
