import { probeGitHubCI, probeGitHubReviewFiles } from "./adapters/github-readonly.mjs";
import { githubCanaryOptions } from "./github-canary.mjs";

// Display only: no conclusion here is a merge permit, and missing provider
// inventory or required-policy reads never become a successful result.
export function projectCurrentHeadCI(observation, pr, now) {
  const fallback = {pr, state:"unavailable"};
  if (!["observed", "no-checks"].includes(observation?.status) ||
      observation.pull?.number !== pr || observation.pull?.state !== "open" ||
      !/^[a-f0-9]{40}$/u.test(observation.pull?.headSha ?? "") ||
      !Number.isSafeInteger(observation.observedAt) || !Number.isSafeInteger(observation.expiresAt) ||
      !(observation.observedAt <= now && now < observation.expiresAt) ||
      !Array.isArray(observation.checkRuns) || !Array.isArray(observation.commitStatuses)) return fallback;
  const statuses = [
    ...observation.checkRuns.map(check => check.state === "completed" ? check.conclusion : check.state),
    ...observation.commitStatuses.map(check => check.state),
  ];
  const failed = new Set(["failure", "error", "timed_out", "action_required", "startup_failure"]);
  const active = new Set(["queued", "pending", "in_progress", "requested", "waiting"]);
  const rules = observation.requiredChecks;
  const required = rules?.kind === "verified-required" && Number.isSafeInteger(rules.count) && rules.count > 0 &&
    Number.isSafeInteger(rules.satisfied) && rules.satisfied >= 0 && rules.satisfied <= rules.count;
  const policyKnown = required || (rules?.kind === "verified-none" && rules.count === 0 && rules.satisfied === 0);
  const state = statuses.some(status => failed.has(status)) ? "failed" :
    statuses.includes("cancelled") ? "cancelled" :
    required && rules.satisfied < rules.count ? "required-pending" :
    statuses.some(status => active.has(status)) ? "pending" :
    statuses.includes("skipped") ? "skipped" :
    !policyKnown || statuses.some(status => status !== "success") ? "unavailable" :
    statuses.length ? "passed" : "not-required";
  const progress = required && state !== "unavailable" &&
    rules.progress?.completed === rules.satisfied && rules.progress?.total === rules.count
    ? {completed:rules.satisfied, total:rules.count} : undefined;
  return {...fallback, state, headSha:observation.pull.headSha, observedAt:observation.observedAt,
    expiresAt:observation.expiresAt, ...(progress && {progress})};
}

export function createGitHubProgressReader(env, fetchImpl, clock, reviewRepo) {
  const credentials = githubCanaryOptions(env);
  if (env.HUB_GITHUB_LIVE_REVIEW_ENABLED !== "1" || !credentials.binding.enabled) return null;
  let reading = false;
  return async pr => {
    if (reading) return {pr, state:"unavailable"};
    reading = true;
    try {
      const observation = await probeGitHubCI({...credentials, pr, fetchImpl, now:clock,
        expectedRepositorySlug:reviewRepo, includeRequiredPolicy:true});
      return projectCurrentHeadCI(observation, pr, clock());
    } finally { reading = false; }
  };
}

export function createGitHubReviewReader(env, fetchImpl, clock, reviewRepo, expectedVisibility, includeIntakeEvidence = false) {
  const credentials = githubCanaryOptions(env);
  if (env.HUB_GITHUB_LIVE_REVIEW_ENABLED !== "1" || !credentials.binding.enabled) return null;
  const failedJobEnabled = env.HUB_GITHUB_LIVE_REVIEW_FAILED_JOB === "1";
  let reading = false;
  return async (pr, expectedFiles, expectedReview, manualDisplay = false) => {
    if (reading) return expectedReview ? {status: "unavailable", retryable: true} : null;
    reading = true;
    try {
      const options = {...credentials, pr, fetchImpl, now: clock, expectedRepositorySlug: reviewRepo, expectedVisibility};
      if (expectedFiles) return await probeGitHubReviewFiles(options, expectedFiles);
      const includeFailedJob = failedJobEnabled && manualDisplay === true && expectedReview === undefined &&
        expectedVisibility === undefined && !includeIntakeEvidence;
      const result = await probeGitHubCI({...options, expectedReview, includeFailedJob});
      if (!["observed", "no-checks"].includes(result.status) || !result.pull?.title) {
        if (expectedReview) return {status: "unavailable", retryable: result.retryable === true};
        return expectedVisibility !== undefined ? {status: "unavailable", reason: result.reason ?? "invalid-pull",
          httpStatus: result.httpStatus, operation: result.operation} : null;
      }
      const {installationId, ownerId} = credentials.binding;
      const {pullId, number, title, baseRef, baseSha, headRef, headSha} = result.pull;
      const checks = result.checkRuns.map(row => ({name: row.name, status: row.conclusion ?? "pending"}));
      for (const row of result.commitStatuses) {
        checks.push({name: row.context, status: row.state});
      }
      const job = result.failedJob;
      const failedJob = includeFailedJob && job ? {runId: job.run_id, jobId: job.job_id} : undefined;
      return {status: result.status, number, title, repository: result.repositorySlug,
        installationId, repositoryId: result.repositoryId, ownerId, pullId,
        baseRef, baseSha, headRef, headSha, observedAt: result.observedAt, checks,
        ciTarget: result.pull.revision, expiresAt: result.expiresAt,
        ...(failedJob ? {failedJob} : {}),
        ...(expectedVisibility !== undefined || includeIntakeEvidence ? {pullState: result.pull.state} : {}),
        ...(expectedVisibility !== undefined ? {
          testMerge: result.testMerge, requiredChecks: result.requiredChecks} : {})};
    } finally {
      reading = false;
    }
  };
}
