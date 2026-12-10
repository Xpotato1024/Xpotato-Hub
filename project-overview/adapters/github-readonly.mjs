import {normalizeCiJobObservation} from "../../apps/local-hub/ci-job-observation.mjs";
import {githubReviewFilesQuery, isGitHubRepositorySlug} from "../domain/github-review.mjs";
import {isProjectV2NodeId, projectKey} from "../domain/project-origin.mjs";

const ORIGIN = "https://api.github.com";
const PAGE_SIZE = 100;
const MAX_PAGES = 10;
const FILE_PAGE_SIZE = 30;
const FILE_BODY_LIMIT = 1024 * 1024;
const PATCH_LIMIT = 8 * 1024;
const TOTAL_PATCH_LIMIT = 64 * 1024;
const TOKEN_LIFETIME_MS = 60 * 60_000;
const FRESHNESS_MS = 5 * 60_000;
const id = value => Number.isSafeInteger(value) && value > 0;
const sha = value => typeof value === "string" && /^[a-f0-9]{40}$/.test(value);
const installToken = value => typeof value === "string" && /^ghs_[\w.-]+$/.test(value);

class ProbeError extends Error {
  constructor(reason, httpStatus, operation) {
    super(reason);
    this.httpStatus = httpStatus;
    this.operation = operation;
  }
}
function requireEvidence(condition, reason) {
  if (!condition) throw new ProbeError(reason);
}

function matchesRepo(repo, {repositoryId, ownerId}) {
  return repo?.id === repositoryId && repo.owner?.id === ownerId;
}

function readPull(pull, binding, number) {
  requireEvidence(pull?.number === number && id(pull.id) && matchesRepo(pull.base?.repo, binding),
    "pull-outside-binding");
  // A deleted head repo and a fork both fall outside this canary's evidence scope.
  requireEvidence(matchesRepo(pull.head?.repo, binding), "head-outside-binding");
  requireEvidence(sha(pull.head.sha) && sha(pull.base.sha) &&
    [pull.head.ref, pull.base.ref].every(ref => typeof ref === "string" && ref.length > 0) &&
    ["open", "closed"].includes(pull.state), "invalid-pull");
  requireEvidence(pull.title === undefined || (typeof pull.title === "string" && pull.title.trim().length > 0),
    "invalid-pull");
  return {pullId: pull.id, number, state: pull.state, revision: "pr-head",
    headSha: pull.head.sha, headRef: pull.head.ref, baseSha: pull.base.sha, baseRef: pull.base.ref,
    ...(pull.title === undefined ? {} : {title: pull.title})};
}

function readRepositorySlug(repo) {
  const owner = repo.owner.login;
  const name = repo.name;
  if (owner === undefined && name === undefined) return null;
  requireEvidence(typeof owner === "string" && typeof name === "string", "invalid-repository-slug");
  const slug = owner + "/" + name;
  requireEvidence(isGitHubRepositorySlug(slug), "invalid-repository-slug");
  return slug;
}

function hasNext(headers, path, query, page) {
  const links = headers.get("link");
  if (links === null) return false;
  const entries = links.split(",").map(link => /^\s*<([^>]+)>;\s*rel="([a-z]+)"\s*$/.exec(link));
  requireEvidence(entries.every(Boolean), "incomplete-pagination");
  const next = entries.filter(entry => entry[2] === "next");
  if (!next.length) {
    requireEvidence(!entries.some(entry => entry[2] === "last" &&
      Number(new URL(entry[1]).searchParams.get("page")) > page), "incomplete-pagination");
    return false;
  }
  requireEvidence(next.length === 1 && page < MAX_PAGES, "incomplete-pagination");
  const url = new URL(next[0][1]);
  const expected = new URLSearchParams({...query, page: String(page + 1)});
  url.searchParams.sort();
  expected.sort();
  requireEvidence(url.origin === ORIGIN && !url.username && !url.password && !url.hash &&
    url.pathname === path && url.searchParams.toString() === expected.toString(),
  "incomplete-pagination");
  return true;
}

async function readPages(get, path, {key, filter, operation} = {}) {
  const query = {per_page: String(PAGE_SIZE), ...(filter ? {filter} : {})};
  const rows = new Map();
  let total;
  for (let page = 1; page <= MAX_PAGES; page++) {
    const {body, headers} = await get(path, {...query, page: String(page)}, operation);
    const items = key ? body?.[key] : body;
    requireEvidence(Array.isArray(items) && items.length <= PAGE_SIZE, "invalid-inventory");
    if (key) {
      total ??= body.total_count;
      requireEvidence(Number.isSafeInteger(total) && total >= 0 && body.total_count === total,
        "incomplete-pagination");
    }
    for (const item of items) {
      requireEvidence(id(item?.id) && !rows.has(item.id), "invalid-inventory");
      rows.set(item.id, item);
    }
    const more = hasNext(headers, path, query, page);
    if (more) {
      requireEvidence(items.length > 0 && (total === undefined || rows.size < total),
        "incomplete-pagination");
    } else if (items.length < PAGE_SIZE || total === rows.size) {
      requireEvidence(total === undefined || total === rows.size, "incomplete-pagination");
      return [...rows.values()];
    }
    // A full page without a total or a next link must still be checked for a following page.
    requireEvidence(page < MAX_PAGES, "incomplete-pagination");
  }
}

async function readCommitCheckRuns(get, commitPath) {
  const {body: suites} = await get(commitPath + "/check-suites", {per_page: "1"}, "check-suites");
  // GitHub's per-ref endpoint caps check runs at the most recent 1,000 suites.
  requireEvidence(Number.isSafeInteger(suites?.total_count) &&
    suites.total_count >= 0 && suites.total_count <= 1_000 &&
    Array.isArray(suites.check_suites) && suites.check_suites.length === Math.min(1, suites.total_count),
  "incomplete-pagination");
  return readPages(get, commitPath + "/check-runs",
    {key: "check_runs", filter: "all", operation: "check-runs"});
}

const CONCLUSIONS = ["success", "failure", "neutral", "cancelled", "skipped", "timed_out",
  "action_required", "stale", "startup_failure"];
const CHECK_STATES = ["queued", "in_progress", "completed", "waiting", "requested", "pending"];
const STATUS_STATES = ["error", "failure", "pending", "success"];

function publicName(value, token) {
  requireEvidence(typeof value === "string" && value.length > 0, "invalid-inventory");
  return value.includes(token) ? "[redacted]" : value.slice(0, 256);
}

async function readBoundedJSON(response) {
  requireEvidence(response.body, "invalid-provider-body");
  const bytes = Buffer.alloc(FILE_BODY_LIMIT);
  const reader = response.body.getReader();
  let length = 0;
  try {
    while (true) {
      const {done, value} = await reader.read();
      if (done) break;
      if (value.byteLength > bytes.length - length) {
        await reader.cancel();
        throw new ProbeError("provider-body-too-large");
      }
      bytes.set(value, length);
      length += value.byteLength;
    }
    return JSON.parse(new TextDecoder("utf-8", {fatal: true}).decode(bytes.subarray(0, length)));
  } finally {
    reader.releaseLock();
  }
}

const projectV2Query = `query ReadProjectV2($id: ID!) {
  node(id: $id) {
    __typename
    ... on ProjectV2 { id title }
  }
}`;

// The caller must supply a configured node ID and an existing, approved Projects read credential.
// The repository-scoped PR/CI binding does not grant access to Projects.
export async function readGitHubProjectV2({nodeId, token, fetchImpl = fetch} = {}) {
  if (!isProjectV2NodeId(nodeId) || typeof token !== "string" || !/^[!-~]+$/.test(token)) {
    return {status: "unknown", reason: "unconfigured"};
  }
  const unavailable = {status: "unknown", reason: "unavailable"};
  try {
    const response = await fetchImpl(ORIGIN + "/graphql", {
      method: "POST",
      headers: {authorization: "Bearer " + token, "content-type": "application/json"},
      body: JSON.stringify({query: projectV2Query, variables: {id: nodeId}}),
      redirect: "error",
      signal: AbortSignal.timeout(5000),
    });
    if (!response.ok) {
      await response.body?.cancel();
      return unavailable;
    }
    const body = await readBoundedJSON(response);
    const node = body?.data?.node;
    if (body?.errors !== undefined || node?.__typename !== "ProjectV2" || node.id !== nodeId ||
        typeof node.title !== "string" || !node.title.trim() || node.title.length > 500 ||
        node.title.includes(token)) return unavailable;
    const project = {name: node.title, origin: {kind: "github-project-v2", nodeId}};
    return {status: "read", project: {id: projectKey(project), ...project}};
  } catch {
    return unavailable;
  }
}

/** The trusted credential source returns a read-only {installationId, token, expiresAt} (UTC epoch ms). */
async function openGitHubRead({binding, pr, getInstallationToken, fetchImpl = fetch, now = Date.now,
  expectedRepositorySlug, expectedVisibility}, {bounded = false} = {}) {
  const {installationId, repositoryId, ownerId} = binding ?? {};
  requireEvidence(binding?.enabled === true && [installationId, repositoryId, ownerId, pr].every(id),
    "binding-required");
  requireEvidence(expectedVisibility === undefined || ["private", "public"].includes(expectedVisibility),
    "invalid-visibility");
  const approved = Object.freeze({installationId, repositoryId, ownerId});
  let credential;
  try {
    credential = await getInstallationToken(approved);
  } catch {
    throw new ProbeError("credential-unavailable");
  }
  const {token, expiresAt} = credential ?? {};
  const startedAt = now();
  requireEvidence(credential?.installationId === installationId && installToken(token) &&
    Number.isSafeInteger(expiresAt) && expiresAt > startedAt &&
    expiresAt - startedAt <= TOKEN_LIFETIME_MS, "credential-unavailable");
  const signal = AbortSignal.timeout(30_000);
  const verifyDeadline = () => signal.throwIfAborted();
  const get = async (path, query, operation, {bounded: boundedRead = bounded} = {}) => {
    const url = new URL(path, ORIGIN);
    if (query) url.search = new URLSearchParams(query);
    requireEvidence(url.origin === ORIGIN && !url.username && !url.password, "provider-error");
    try {
      const response = await fetchImpl(url, {method: "GET", redirect: "error", cache: "no-store", signal,
        headers: {Accept: "application/vnd.github+json", Authorization: "Bearer " + token,
          "X-GitHub-Api-Version": "2022-11-28", "User-Agent": "Xpotato-Hub-CI-Canary"}});
      if (response.status !== 200 || response.redirected) {
        await response.body?.cancel().catch(() => {});
        throw new ProbeError(response.redirected ? "unexpected-redirect" : "provider-error", response.status, operation);
      }
      const body = boundedRead ? await readBoundedJSON(response) : await response.json();
      return {body, headers: response.headers};
    } catch (error) {
      if (error instanceof DOMException && (error.name === "TimeoutError" ||
        (error.name === "AbortError" && signal.aborted))) throw new ProbeError("provider-timeout");
      throw error;
    }
  };

  // Keep resource requests on the immutable repo ID even if a slug is renamed or reused.
  const repoPath = "/repositories/" + repositoryId;
  const pullPath = repoPath + "/pulls/" + pr;
  const verifyBinding = async () => {
    const {body: allowed, headers} = await get("/installation/repositories", {per_page: "2"}, "installation");
    requireEvidence(allowed?.total_count === 1 && allowed.repositories?.length === 1 &&
      Array.isArray(allowed.repositories) && matchesRepo(allowed.repositories[0], approved) &&
      headers.get("link") === null, "installation-scope-mismatch");
    const {body: repo} = await get(repoPath, undefined, "repository");
    requireEvidence(matchesRepo(repo, approved), "repository-scope-mismatch");
    if (expectedVisibility !== undefined) {
      requireEvidence(repo.private === (expectedVisibility === "private") &&
        (repo.visibility === undefined || repo.visibility === expectedVisibility), "repository-visibility-mismatch");
    }
    const repositorySlug = readRepositorySlug(repo);
    requireEvidence(expectedRepositorySlug === undefined ||
      (repositorySlug !== null && repositorySlug === expectedRepositorySlug), "repository-slug-mismatch");
    return repositorySlug;
  };
  const verifyPull = async (read = get) => {
    const {body} = await read(pullPath, undefined, "pull");
    return {pull: readPull(body, approved, pr), changedFiles: body.changed_files};
  };
  const validUntil = Math.min(startedAt + FRESHNESS_MS, expiresAt);
  const verifyFreshness = () => {
    const finishedAt = now();
    requireEvidence(finishedAt >= startedAt, "invalid-observation-time");
    requireEvidence(finishedAt < validUntil, "observation-stale");
  };
  return {approved, token, startedAt, validUntil, get, repoPath, pullPath, verifyBinding, verifyPull,
    verifyFreshness, verifyDeadline};
}

// Only smoke runs request policy reads. Keep rule names and provider bodies inside the adapter.
const nonCIRules = new Set(["creation", "update", "deletion", "required_linear_history",
  "required_signatures", "pull_request", "non_fast_forward", "commit_message_pattern",
  "commit_author_email_pattern", "committer_email_pattern", "branch_name_pattern",
  "file_path_restriction", "max_file_path_length", "file_extension_restriction", "max_file_size"]);

function requiredContext(name, appId) {
  requireEvidence(typeof name === "string" && name.trim().length > 0 &&
    (appId === null || id(appId)), "invalid-policy");
  return {name, appId};
}

async function readRequiredPolicy(get, repositorySlug, pull) {
  try {
    const repo = "/repos/" + repositorySlug;
    const ref = encodeURIComponent(pull.baseRef);
    const branchPath = repo + "/branches/" + ref;
    const {body: branch} = await get(branchPath, undefined, "base-branch");
    requireEvidence(branch?.name === pull.baseRef && branch.commit?.sha === pull.baseSha,
      "stale-revision");
    requireEvidence(typeof branch.protected === "boolean", "invalid-policy");
    const required = [];
    if (branch.protected) {
      const {body: classic} = await get(branchPath + "/protection/required_status_checks", undefined, "classic-checks");
      requireEvidence(Array.isArray(classic?.contexts) &&
        (classic.checks === undefined || Array.isArray(classic.checks)), "invalid-policy");
      const checks = (classic.checks ?? []).map(check => requiredContext(check?.context,
        check?.app_id === -1 ? null : check?.app_id));
      // The name-only list cannot tell us whether a source App was configured.
      requireEvidence(classic.contexts.every(context => checks.some(check => check.name === context)),
        "incomplete-check-provenance");
      required.push(...checks);
    }
    const query = {per_page: String(PAGE_SIZE)};
    const {body: rules, headers} = await get(repo + "/rules/branches/" + ref, query, "branch-rules");
    // The smoke sandbox must fit in a single, demonstrably complete page.
    requireEvidence(Array.isArray(rules) && rules.length < PAGE_SIZE &&
      headers.get("link") === null, "incomplete-policy");
    for (const rule of rules) {
      if (nonCIRules.has(rule?.type)) continue;
      requireEvidence(rule?.type === "required_status_checks" &&
        Array.isArray(rule.parameters?.required_status_checks) &&
        rule.parameters.required_status_checks.length > 0, "unsupported-policy");
      for (const check of rule.parameters.required_status_checks) {
        required.push(requiredContext(check?.context, check?.integration_id ?? null));
      }
    }
    return {kind: required.length ? "verified-required" : "verified-none",
      entries: [...new Set(required.map(row => JSON.stringify(row)))].sort()};
  } catch (error) {
    if (error instanceof ProbeError && error.message === "stale-revision") throw error;
    return {kind: "unknown",
      reason: error instanceof ProbeError ? error.message : "provider-error",
      ...(error instanceof ProbeError && error.httpStatus ?
        {httpStatus: error.httpStatus, operation: error.operation} : {})};
  }
}

function summarizeRequiredPolicy(policy, current, checks, statuses) {
  if (policy.kind === "unknown") return policy;
  if (current.kind === "unknown") return current;
  if (JSON.stringify(policy) !== JSON.stringify(current)) {
    return {kind: "unknown", reason: "policy-changed"};
  }
  const {kind, entries} = policy;
  const satisfied = entries.filter(entry => {
    const {name, appId} = JSON.parse(entry);
    const namedChecks = checks.filter(check => check.name === name && (appId === null || check.app?.id === appId));
    const namedStatuses = statuses.filter(status => status.context === name);
    if (namedChecks.length + namedStatuses.length !== 1) return false;
    return namedChecks.length === 1 ? namedChecks[0].conclusion === "success" :
      appId === null && namedStatuses[0].state === "success";
  }).length;
  return {kind, count: entries.length, satisfied};
}

async function readFailedJobEvidence(get, {repoPath, repositoryId, repositorySlug, pull, checks, verifyPull}) {
  const detailsPrefix = "https://github.com/" + repositorySlug + "/actions/runs/";
  for (const check of checks) {
    if (check.app?.slug !== "github-actions" || check.head_sha !== pull.headSha ||
        check.status !== "completed" || check.conclusion !== "failure" ||
        typeof check.details_url !== "string" || !check.details_url.startsWith(detailsPrefix)) continue;
    const match = /^([1-9][0-9]*)\/job\/([1-9][0-9]*)$/.exec(check.details_url.slice(detailsPrefix.length));
    if (!match || check.details_url !== detailsPrefix + match[0]) continue;
    const runId = Number(match[1]);
    const jobId = Number(match[2]);
    if (!id(runId) || !id(jobId)) continue;

    const runPath = repoPath + "/actions/runs/" + runId;
    const {body: run} = await get(runPath, undefined, "workflow-run");
    requireEvidence(run?.id === runId && id(run.run_attempt) && id(run.workflow_id) &&
      run.repository?.id === repositoryId && run.head_sha === pull.headSha, "invalid-workflow-run");
    const {run_attempt: attempt, workflow_id: workflowId} = run;
    const {body, headers} = await get(runPath + "/attempts/" + attempt + "/jobs",
      {per_page: String(PAGE_SIZE), page: "1"}, "attempt-jobs");
    const jobs = body?.jobs;
    requireEvidence(Array.isArray(jobs) && jobs.length <= PAGE_SIZE && body.total_count === jobs.length &&
      headers.get("link") === null && jobs.every(job => id(job?.id)) &&
      new Set(jobs.map(job => job.id)).size === jobs.length, "incomplete-pagination");
    const job = jobs.find(row => row.id === jobId);
    const checkUrl = ORIGIN + "/repos/" + repositorySlug + "/check-runs/" + check.id;
    requireEvidence(job?.check_run_url === checkUrl && check.url === checkUrl &&
      checks.filter(row => row.url === checkUrl).length === 1, "missing-job-check");

    const {pull: current} = await verifyPull(get);
    requireEvidence(pull.title === current.title && Object.keys(pull).every(key => pull[key] === current[key]),
      "pull-changed");
    const snapshot = {
      currentPr: {id: current.pullId, number: current.number, head: {sha: current.headSha},
        base: {repo: {id: repositoryId, full_name: repositorySlug}}},
      latestRun: run,
      attemptJobs: {repo_id: repositoryId, run_id: runId, run_attempt: attempt, jobs},
      checkRead: {repo_id: repositoryId, check_run: check},
    };
    requireEvidence(normalizeCiJobObservation(snapshot, jobId), "invalid-job-observation");
    const {body: inventory, headers: runHeaders} = await get(repoPath + "/actions/workflows/" + workflowId + "/runs",
      {head_sha: current.headSha, per_page: String(PAGE_SIZE), page: "1"}, "workflow-runs");
    const runs = inventory?.workflow_runs;
    requireEvidence(Array.isArray(runs) && runs.length <= PAGE_SIZE && inventory.total_count === runs.length &&
      runHeaders.get("link") === null && runs.every(row => id(row?.id)) &&
      new Set(runs.map(row => row.id)).size === runs.length, "incomplete-pagination");
    // A second run makes the observation ambiguous even without a PR association.
    requireEvidence(runs.length === 1, "ambiguous-workflow-run");
    const [latestRun] = runs;
    requireEvidence(latestRun.id === runId && latestRun.run_attempt === attempt && latestRun.workflow_id === workflowId &&
      latestRun.repository?.id === repositoryId && latestRun.head_sha === current.headSha &&
      latestRun.event === "pull_request", "stale-ci");
    return normalizeCiJobObservation({...snapshot, latestRun}, jobId);
  }
  return null;
}

export async function probeGitHubCI(options) {
  const smoke = options.expectedVisibility !== undefined;
  const expected = options.expectedReview;
  const result = {source: "github-app", status: "uncertain", reason: null, repositoryId: null,
    pull: null, observedAt: null, expiresAt: null, checkRuns: [], commitStatuses: [],
    requiredChecks: "unknown", testMerge: "not-collected", mergeQueue: "not-collected",
    progress: null, etaMinutes: null, mergeAuthorized: false};

  try {
    if (expected) {
      const {binding, pr, expectedRepositorySlug} = options;
      requireEvidence(expected.number === pr && expected.repository === expectedRepositorySlug &&
        expected.repositoryId === String(binding.repositoryId) && expected.installationId === String(binding.installationId) &&
        expected.ownerId === String(binding.ownerId), "bounds-mismatch");
    }
    const {approved: {repositoryId}, token, startedAt, validUntil, get, repoPath,
      verifyBinding, verifyPull, verifyFreshness, verifyDeadline} = await openGitHubRead(options,
      {bounded: smoke});
    const readCurrentPull = async () => {
      const {pull} = await verifyPull();
      if (expected) requireEvidence(pull.title && pull.state === "open" && String(pull.pullId) === expected.prId &&
        pull.baseSha === expected.baseSha && pull.headSha === expected.headSha, "stale-revision");
      return pull;
    };
    const repositorySlug = await verifyBinding();
    const pull = await readCurrentPull();
    const policy = smoke ? await readRequiredPolicy(get, repositorySlug, pull) : null;
    const commitPath = repoPath + "/commits/" + pull.headSha;
    const checks = await readCommitCheckRuns(get, commitPath);
    const checkRuns = checks.map(row => {
      if (policy) requireEvidence(row.head_sha === pull.headSha, "stale-ci");
      requireEvidence(row.head_sha === pull.headSha && id(row.app?.id) &&
        CHECK_STATES.includes(row.status) && (row.status === "completed" ?
          CONCLUSIONS.includes(row.conclusion) : row.conclusion === null), "invalid-inventory");
      return {id: row.id, appId: row.app.id, name: publicName(row.name, token),
        state: row.status, conclusion: row.conclusion};
    });
    const statuses = await readPages(get, commitPath + "/statuses", {operation: "commit-statuses"});
    const commitStatuses = statuses.map(row => {
      requireEvidence(id(row.creator?.id) && STATUS_STATES.includes(row.state), "invalid-inventory");
      return {id: row.id, creatorId: row.creator.id, context: publicName(row.context, token), state: row.state};
    });
    const currentPolicy = policy && await readRequiredPolicy(get, repositorySlug, pull);
    const current = await readCurrentPull();
    requireEvidence(pull.title === current.title && Object.keys(pull).every(key => pull[key] === current[key]),
      "pull-changed");
    requireEvidence(await verifyBinding() === repositorySlug, "repository-changed");
    verifyFreshness();
    let failedJob;
    if (!smoke && options.includeFailedJob === true && repositorySlug && pull.state === "open") {
      // Optional reads share the completed base observation's read session and deadline.
      let remaining = 4;
      const getOptional = async (path, query, operation) => {
        requireEvidence(remaining > 0, "optional-read-limit");
        verifyDeadline();
        verifyFreshness();
        remaining--;
        return get(path, query, operation, {bounded: true});
      };
      try {
        const evidence = await readFailedJobEvidence(getOptional, {
          repoPath, repositoryId, repositorySlug, pull, checks, verifyPull,
        });
        if (evidence) {
          verifyDeadline();
          verifyFreshness();
          failedJob = evidence;
        }
      } catch {
        // The completed base observation remains usable when optional reads fail.
      }
    }
    return {...result, repositoryId,
      ...(failedJob ? {failedJob} : {}),
      ...(repositorySlug && !repositorySlug.includes(token) ? {repositorySlug} : {}),
      pull: {...pull, headRef: publicName(pull.headRef, token), baseRef: publicName(pull.baseRef, token),
        ...(pull.title === undefined ? {} : {title: publicName(pull.title, token)})}, checkRuns, commitStatuses,
      observedAt: startedAt, expiresAt: validUntil,
      requiredChecks: policy ? summarizeRequiredPolicy(policy, currentPolicy, checks, statuses) : "unknown",
      status: checkRuns.length || commitStatuses.length ? "observed" : "no-checks"};
  } catch (error) {
    const reason = error instanceof ProbeError ? error.message : "provider-error";
    return {...result, reason, status: reason === "observation-stale" ? "stale" : "uncertain",
      ...(expected && (reason === "observation-stale" || reason === "provider-timeout" ||
        (error instanceof ProbeError && reason === "provider-error" && error.httpStatus === 503)) ?
        {retryable: true} : {}),
      ...(smoke && error instanceof ProbeError && error.httpStatus ?
        {httpStatus: error.httpStatus, operation: error.operation} : {})};
  }
}

function readFilePreviews(rows, token) {
  const filenames = new Set();
  let remaining = TOTAL_PATCH_LIMIT;
  return rows.map(row => {
    requireEvidence(typeof row?.filename === "string" && row.filename.length > 0 &&
      !filenames.has(row.filename) && (row.patch == null || typeof row.patch === "string"), "invalid-files");
    filenames.add(row.filename);
    const filename = row.filename.includes(token) ? "[redacted]" : row.filename;
    if (row.patch == null) return {filename, patchStatus: "missing"};
    if (row.patch.includes(token)) return {filename, patchStatus: "redacted"};
    const bytes = Buffer.from(row.patch, "utf8");
    let end = Math.min(bytes.length, PATCH_LIMIT, remaining);
    // Move a clipped boundary back to the start of its UTF-8 code point.
    while (end < bytes.length && (bytes[end] & 0xc0) === 0x80) end--;
    remaining -= end;
    return {filename, patchStatus: end === bytes.length ? "preview" : "truncated",
      patch: bytes.toString("utf8", 0, end)};
  });
}

const BOUNDS_ERRORS = new Set(["bounds-mismatch", "installation-scope-mismatch", "repository-scope-mismatch",
  "repository-visibility-mismatch", "pull-outside-binding", "head-outside-binding"]);

export async function probeGitHubReviewFiles(options, expected) {
  let phase = "before";
  try {
    const {binding, pr} = options;
    const expectedQuery = githubReviewFilesQuery(expected);
    requireEvidence(expectedQuery && expected.number === pr && expected.installationId === binding?.installationId &&
      expected.repositoryId === binding.repositoryId && expected.ownerId === binding.ownerId, "bounds-mismatch");
    const {approved, token, get, pullPath, verifyBinding, verifyPull, verifyFreshness} =
      await openGitHubRead(options, {bounded: true});
    const sample = async () => {
      await verifyBinding();
      const {pull, changedFiles} = await verifyPull();
      const {number, pullId, baseSha, headSha} = pull;
      const selection = {...approved, number, pullId, baseSha, headSha};
      requireEvidence(githubReviewFilesQuery(selection) === expectedQuery, "bounds-mismatch");
      requireEvidence(Number.isSafeInteger(changedFiles) && changedFiles >= 0, "invalid-file-count");
      return {selection, changedFiles, pullState: pull.state};
    };

    const {selection, changedFiles, pullState} = await sample();
    const {body, headers} = await get(pullPath + "/files", {per_page: String(FILE_PAGE_SIZE), page: "1"});
    phase = "after";
    // The REST files endpoint is mutable. These samples detect a change in the observed bounds.
    const current = await sample();
    requireEvidence(current.changedFiles === changedFiles && current.pullState === pullState, "bounds-mismatch");
    requireEvidence(Array.isArray(body) && body.length <= FILE_PAGE_SIZE && body.length <= changedFiles,
      "invalid-files");
    const files = readFilePreviews(body, token);
    verifyFreshness();
    return {status: "observed", ...selection, changedFiles, files,
      ...(options.expectedVisibility === undefined ? {} : {pullState}),
      partial: files.length !== changedFiles || headers.get("link") !== null};
  } catch (error) {
    return error instanceof ProbeError && BOUNDS_ERRORS.has(error.message) ?
      {status: "bounds-mismatch", phase} : {status: "unavailable"};
  }
}

export async function observeGitHubFailedJob(options) {
  const {runId, jobId, headSha} = options ?? {};
  try {
    requireEvidence(id(runId) && id(jobId) && sha(headSha), "invalid-job-selection");
    const {approved: {repositoryId}, get, repoPath, verifyBinding, verifyPull, verifyFreshness} =
      await openGitHubRead(options, {bounded: true});
    const repositorySlug = await verifyBinding();
    requireEvidence(repositorySlug !== null, "invalid-repository-slug");
    const {pull} = await verifyPull();
    requireEvidence(pull.headSha === headSha, "stale-revision");

    const runPath = repoPath + "/actions/runs/" + runId;
    const readRun = async () => {
      const {body} = await get(runPath, undefined, "workflow-run");
      requireEvidence(body?.id === runId && id(body.run_attempt) &&
        body.repository?.id === repositoryId && body.head_sha === headSha, "invalid-workflow-run");
      return body;
    };
    const latestRun = await readRun();
    const {run_attempt: attempt} = latestRun;
    const jobs = await readPages(get, runPath + "/attempts/" + attempt + "/jobs",
      {key: "jobs", operation: "attempt-jobs"});
    const job = jobs.find(row => row.id === jobId);
    requireEvidence(typeof job?.check_run_url === "string", "missing-job-check");
    const checks = await readCommitCheckRuns(get, repoPath + "/commits/" + headSha);
    const matchedChecks = checks.filter(row => row.url === job.check_run_url);
    requireEvidence(matchedChecks.length === 1, "missing-job-check");

    const snapshot = {
      currentPr: {id: pull.pullId, number: pull.number, head: {sha: pull.headSha},
        base: {repo: {id: repositoryId, full_name: repositorySlug}}},
      latestRun,
      attemptJobs: {repo_id: repositoryId, run_id: runId, run_attempt: attempt, jobs},
      checkRead: {repo_id: repositoryId, check_run: matchedChecks[0]},
    };
    requireEvidence(normalizeCiJobObservation(snapshot, jobId), "invalid-job-observation");

    const {pull: current} = await verifyPull();
    requireEvidence(pull.title === current.title && Object.keys(pull).every(key => pull[key] === current[key]),
      "pull-changed");
    const currentRun = await readRun();
    requireEvidence(currentRun.run_attempt === attempt, "stale-ci");
    requireEvidence(await verifyBinding() === repositorySlug, "repository-changed");
    verifyFreshness();
    return normalizeCiJobObservation({...snapshot, latestRun: currentRun}, jobId);
  } catch {
    return null;
  }
}
