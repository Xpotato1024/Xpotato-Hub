export const CI_REPAIR_APPLICATION_ID = 0x43495250; // CIRP

export function readApplicationId(db) {
  return db.prepare('PRAGMA main.application_id').get().application_id;
}

export function listCiRepairCandidates(db, limit = 50) {
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) {
    throw new RangeError('limit must be an integer from 1 to 100');
  }
  if (readApplicationId(db) !== CI_REPAIR_APPLICATION_ID) {
    throw new Error('Database does not belong to the CI repair recorder');
  }
  return db.prepare(`
    SELECT repo_id, pr_id, pr_number, head_sha, run_id, run_attempt,
           check_run_id, job_id, observed_at, recorded_at, classification
    FROM main.ci_repair_candidates
    ORDER BY repo_id, pr_id, head_sha, run_id, run_attempt, check_run_id
    LIMIT ?
  `).all(limit);
}
