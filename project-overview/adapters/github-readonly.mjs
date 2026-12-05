import {isGitHubRepositorySlug} from "../domain/github-review.mjs";

const ORIGIN = "https://api.github.com";
const PAGE_SIZE = 100;
const MAX_PAGES = 10;
const TOKEN_LIFETIME_MS = 60 * 60_000;
const FRESHNESS_MS = 5 * 60_000;
const id = value => Number.isSafeInteger(value) && value > 0;
const sha = value => typeof value === "string" && /^[a-f0-9]{40}$/.test(value);
const installToken = value => typeof value === "string" && /^ghs_[\w.-]+$/.test(value);

class ProbeError extends Error {}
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

async function readPages(get, path, {key, filter} = {}) {
  const query = {per_page: String(PAGE_SIZE), ...(filter ? {filter} : {})};
  const rows = new Map();
  let total;
  for (let page = 1; page <= MAX_PAGES; page++) {
    const {body, headers} = await get(path, {...query, page: String(page)});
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

const CONCLUSIONS = ["success", "failure", "neutral", "cancelled", "skipped", "timed_out",
  "action_required", "stale", "startup_failure"];
const CHECK_STATES = ["queued", "in_progress", "completed", "waiting", "requested", "pending"];
const STATUS_STATES = ["error", "failure", "pending", "success"];

function publicName(value, token) {
  requireEvidence(typeof value === "string" && value.length > 0, "invalid-inventory");
  return value.includes(token) ? "[redacted]" : value.slice(0, 256);
}

/**
 * The trusted server credential source mints a one-repository, read-only installation token
 * for the supplied binding and returns {installationId, token, expiresAt} (UTC epoch ms).
 */
export async function probeGitHubCI({binding, pr, getInstallationToken, fetchImpl = fetch, now = Date.now}) {
  const result = {source: "github-app", status: "uncertain", reason: null, repositoryId: null,
    pull: null, observedAt: null, expiresAt: null, checkRuns: [], commitStatuses: [],
    requiredChecks: "unknown", testMerge: "not-collected", mergeQueue: "not-collected",
    progress: null, etaMinutes: null, mergeAuthorized: false};

  try {
    const {installationId, repositoryId, ownerId} = binding ?? {};
    requireEvidence(binding?.enabled === true && [installationId, repositoryId, ownerId, pr].every(id),
      "binding-required");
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
    const get = async (path, query) => {
      const url = new URL(path, ORIGIN);
      if (query) url.search = new URLSearchParams(query);
      requireEvidence(url.origin === ORIGIN && !url.username && !url.password, "provider-error");
      const response = await fetchImpl(url, {method: "GET", redirect: "error", cache: "no-store", signal,
        headers: {Accept: "application/vnd.github+json", Authorization: "Bearer " + token,
          "X-GitHub-Api-Version": "2022-11-28", "User-Agent": "Xpotato-Hub-CI-Canary"}});
      if (response.status !== 200 || response.redirected) {
        await response.body?.cancel();
        throw new ProbeError("provider-error");
      }
      return {body: await response.json(), headers: response.headers};
    };

    // Keep resource requests on the immutable repo ID even if a slug is renamed or reused.
    const repoPath = "/repositories/" + repositoryId;
    const verifyBinding = async () => {
      const {body: allowed, headers} = await get("/installation/repositories", {per_page: "2"});
      requireEvidence(allowed?.total_count === 1 && allowed.repositories?.length === 1 &&
        Array.isArray(allowed.repositories) && matchesRepo(allowed.repositories[0], approved) &&
        headers.get("link") === null, "installation-scope-mismatch");
      const {body: repo} = await get(repoPath);
      requireEvidence(matchesRepo(repo, approved), "repository-scope-mismatch");
      return readRepositorySlug(repo);
    };
    const verifyPull = async () => readPull((await get(repoPath + "/pulls/" + pr)).body, approved, pr);

    const repositorySlug = await verifyBinding();
    const pull = await verifyPull();
    const commitPath = repoPath + "/commits/" + pull.headSha;
    const {body: suites} = await get(commitPath + "/check-suites", {per_page: "1"});
    // GitHub's per-ref endpoint caps check runs at the most recent 1,000 suites.
    requireEvidence(Number.isSafeInteger(suites?.total_count) &&
      suites.total_count >= 0 && suites.total_count <= 1_000 &&
      Array.isArray(suites.check_suites) && suites.check_suites.length === Math.min(1, suites.total_count),
    "incomplete-pagination");
    const checks = await readPages(get, commitPath + "/check-runs", {key: "check_runs", filter: "all"});
    const statuses = await readPages(get, commitPath + "/statuses");
    const current = await verifyPull();
    requireEvidence(pull.title === current.title && Object.keys(pull).every(key => pull[key] === current[key]),
      "pull-changed");
    requireEvidence(await verifyBinding() === repositorySlug, "repository-changed");

    const validUntil = Math.min(startedAt + FRESHNESS_MS, expiresAt);
    const finishedAt = now();
    requireEvidence(finishedAt >= startedAt && finishedAt < validUntil, "observation-stale");
    const checkRuns = checks.map(row => {
      requireEvidence(row.head_sha === pull.headSha && id(row.app?.id) &&
        CHECK_STATES.includes(row.status) && (row.status === "completed" ?
          CONCLUSIONS.includes(row.conclusion) : row.conclusion === null), "invalid-inventory");
      return {id: row.id, appId: row.app.id, name: publicName(row.name, token),
        state: row.status, conclusion: row.conclusion};
    });
    const commitStatuses = statuses.map(row => {
      requireEvidence(id(row.creator?.id) && STATUS_STATES.includes(row.state), "invalid-inventory");
      return {id: row.id, creatorId: row.creator.id, context: publicName(row.context, token), state: row.state};
    });
    return {...result, repositoryId,
      ...(repositorySlug && !repositorySlug.includes(token) ? {repositorySlug} : {}),
      pull: {...pull, headRef: publicName(pull.headRef, token), baseRef: publicName(pull.baseRef, token),
        ...(pull.title === undefined ? {} : {title: publicName(pull.title, token)})}, checkRuns, commitStatuses,
      observedAt: startedAt, expiresAt: validUntil,
      status: checkRuns.length || commitStatuses.length ? "observed" : "no-checks"};
  } catch (error) {
    const reason = error instanceof ProbeError ? error.message : "provider-error";
    return {...result, reason, status: reason === "observation-stale" ? "stale" : "uncertain"};
  }
}
