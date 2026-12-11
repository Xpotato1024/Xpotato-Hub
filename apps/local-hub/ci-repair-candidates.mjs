import { observeGitHubRepairableJob } from "../../project-overview/adapters/github-readonly.mjs";

const CI_REPAIR_APPLICATION_ID = 0x43495250; // CIRP
const MAX_IDENTIFIER_DIGITS = 20;
const MAX_TARGET_VERSION_LENGTH = 128;

function readApplicationId(db) {
  return db.prepare('PRAGMA main.application_id').get().application_id;
}

// The caller owns this dedicated database and publishes approved PR and run bindings atomically.
// Change target_version when approval or head changes. Remove the target when approval is revoked.
export function initializeCiRepairRecorder(db) {
  db.exec('PRAGMA busy_timeout = 5000; BEGIN IMMEDIATE;');
  try {
    const applicationId = readApplicationId(db);
    if (applicationId !== CI_REPAIR_APPLICATION_ID) {
      if (applicationId !== 0 || db.prepare('SELECT 1 FROM main.sqlite_schema LIMIT 1').get()) {
        throw new Error('Cannot initialize CI repair recorder in an unrelated database');
      }
      createRecorderSchema(db);
      db.exec(`PRAGMA main.application_id = ${CI_REPAIR_APPLICATION_ID}`);
    }
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

function createRecorderSchema(db) {
  db.exec(`
    CREATE TABLE main.ci_targets (
      repo_id TEXT NOT NULL,
      pr_id TEXT NOT NULL,
      pr_number INTEGER NOT NULL,
      head_sha TEXT NOT NULL,
      target_version TEXT NOT NULL,
      valid_until INTEGER NOT NULL,
      PRIMARY KEY (repo_id, pr_id)
    ) STRICT;
    CREATE TABLE main.ci_run_bindings (
      repo_id TEXT NOT NULL,
      pr_id TEXT NOT NULL,
      run_id TEXT NOT NULL,
      target_version TEXT NOT NULL,
      run_attempt INTEGER NOT NULL,
      valid_until INTEGER NOT NULL,
      PRIMARY KEY (repo_id, pr_id, run_id)
    ) STRICT;
    CREATE TABLE main.ci_repair_candidates (
      repo_id TEXT NOT NULL,
      pr_id TEXT NOT NULL,
      pr_number INTEGER NOT NULL,
      head_sha TEXT NOT NULL,
      run_id TEXT NOT NULL,
      run_attempt INTEGER NOT NULL,
      check_run_id TEXT NOT NULL,
      job_id TEXT NOT NULL,
      observed_at INTEGER NOT NULL,
      recorded_at INTEGER NOT NULL,
      classification TEXT NOT NULL CHECK (classification = 'repairable'),
      PRIMARY KEY (repo_id, pr_id, head_sha, run_id, run_attempt, check_run_id),
      UNIQUE (repo_id, pr_id, head_sha, run_id, run_attempt, job_id)
    ) STRICT;`);
}

const identityFields = ['repo_id', 'pr_id', 'run_id', 'job_id', 'check_run_id'];
const positiveInteger = (value) => Number.isSafeInteger(value) && value > 0;
const validIdentifier = (value) =>
  typeof value === 'string' && value.length <= MAX_IDENTIFIER_DIGITS &&
  /^[1-9]/.test(value) && !/[^0-9]/.test(value);
const validTargetVersion = (value) =>
  typeof value === 'string' && value.length > 0 && value.length <= MAX_TARGET_VERSION_LENGTH &&
  !/[^A-Za-z0-9_-]/.test(value);

export function recordCiRepairCandidate(db, o) {
  if (!o || o.verified !== true || o.classification !== 'repairable' ||
      o.job_status !== 'completed' || o.job_conclusion !== 'failure' ||
      o.check_status !== 'completed' || o.check_conclusion !== 'failure' ||
      !identityFields.every((key) => validIdentifier(o[key])) ||
      !positiveInteger(o.pr_number) || !positiveInteger(o.run_attempt) ||
      typeof o.head_sha !== 'string' || o.head_sha.length !== 40 || !/^[0-9a-f]{40}$/.test(o.head_sha) ||
      !validTargetVersion(o.target_version) ||
      !positiveInteger(o.observed_at) || !positiveInteger(o.expires_at)) {
    return { status: 'rejected', reason: 'ineligible-observation' };
  }

  db.exec('BEGIN IMMEDIATE');
  try {
    if (readApplicationId(db) !== CI_REPAIR_APPLICATION_ID) {
      throw new Error('Database does not belong to the CI repair recorder');
    }
    const result = compareAndRecord(db, o, Date.now());
    db.exec('COMMIT');
    return result;
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

function compareAndRecord(db, o, now) {
  if (o.observed_at > now || o.expires_at <= now) {
    return { status: 'rejected', reason: 'expired-or-future-observation' };
  }
  const binding = db.prepare(`
    SELECT 1
    FROM main.ci_targets AS target
    JOIN main.ci_run_bindings AS run
      ON run.repo_id = target.repo_id AND run.pr_id = target.pr_id
      AND run.target_version = target.target_version
    WHERE target.repo_id = ? AND target.pr_id = ? AND target.pr_number = ?
      AND target.head_sha = ? AND target.target_version = ? AND run.run_id = ?
      AND run.run_attempt = ? AND target.valid_until > ? AND run.valid_until > ?
  `).get(o.repo_id, o.pr_id, o.pr_number, o.head_sha, o.target_version, o.run_id,
    o.run_attempt, now, now);
  if (!binding) return { status: 'rejected', reason: 'noncurrent-binding' };

  const key = [o.repo_id, o.pr_id, o.head_sha, o.run_id, o.run_attempt];
  const matches = db.prepare(`
    SELECT * FROM main.ci_repair_candidates
    WHERE repo_id = ? AND pr_id = ? AND head_sha = ? AND run_id = ? AND run_attempt = ?
      AND (check_run_id = ? OR job_id = ?)
  `).all(...key, o.check_run_id, o.job_id);
  if (matches.length) {
    const [candidate] = matches;
    if (matches.length !== 1 || candidate.job_id !== o.job_id ||
        candidate.check_run_id !== o.check_run_id || candidate.pr_number !== o.pr_number) {
      return { status: 'rejected', reason: 'identity-conflict' };
    }
    return { status: 'existing', candidate };
  }

  const candidate = db.prepare(`
    INSERT INTO main.ci_repair_candidates
      (repo_id, pr_id, head_sha, run_id, run_attempt, check_run_id, job_id, pr_number,
       observed_at, recorded_at, classification)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING *
  `).get(...key, o.check_run_id, o.job_id, o.pr_number, o.observed_at, now, o.classification);
  return { status: 'created', candidate };
}

// Use an already initialized, dedicated recorder. The host supplies a trusted
// exact job policy and its matching target version. This only records evidence;
// it does not publish a target, start a task, or send a GitHub write.
export async function observeAndRecordCiRepairCandidate(db, options, policy) {
  const targetVersion = policy?.targetVersion;
  if (!validTargetVersion(targetVersion) || !policy?.allowedJob) {
    return { status: 'rejected', reason: 'repair-policy-required' };
  }
  const allowedJob = Object.freeze({ ...policy.allowedJob });
  const observation = await observeGitHubRepairableJob(options, allowedJob);
  if (!observation) return { status: 'rejected', reason: 'ineligible-observation' };
  return recordCiRepairCandidate(db, { ...observation, target_version: targetVersion });
}
