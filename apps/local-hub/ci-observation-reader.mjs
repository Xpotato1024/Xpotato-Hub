const PAGE_SIZE = 100;
const MAX_PAGES = 10;

const positiveInteger = (value) => Number.isSafeInteger(value) && value > 0;

function id(value) {
  const text = positiveInteger(value) ? String(value) : value;
  return typeof text === 'string' && /^[1-9][0-9]{0,19}$/.test(text) ? text : null;
}

function failed(value) {
  return value?.status === 'completed' && value.conclusion === 'failure';
}

function prIdentity(pr, fullName, prNumber) {
  if (pr?.number !== prNumber || pr.base?.repo?.full_name !== fullName ||
      !id(pr.id) || !id(pr.base.repo.id) ||
      typeof pr.head?.sha !== 'string' || !/^[0-9a-f]{40}$/.test(pr.head.sha)) return null;
  return { prId: id(pr.id), repoId: id(pr.base.repo.id), head: pr.head.sha };
}

function matchesRun(run, runId, prNumber, { prId, repoId, head }) {
  if (id(run?.id) !== runId || id(run.repository?.id) !== repoId ||
      !positiveInteger(run.run_attempt) || run.head_sha !== head ||
      !Array.isArray(run.pull_requests) || run.pull_requests.length !== 1) return false;
  const [linked] = run.pull_requests;
  return id(linked?.id) === prId && linked.number === prNumber &&
    id(linked.base?.repo?.id) === repoId && linked.head?.sha === head;
}

async function listAttemptJobs(getJson, path, runId, attempt, head) {
  const jobs = new Map();
  let total;
  for (let page = 1; page <= MAX_PAGES; page += 1) {
    const response = await getJson(`${path}?per_page=${PAGE_SIZE}&page=${page}`);
    const count = response?.total_count;
    if (!Number.isSafeInteger(count) || count < 0 || count > PAGE_SIZE * MAX_PAGES ||
        (total !== undefined && count !== total) || !Array.isArray(response.jobs) ||
        response.jobs.length !== Math.min(PAGE_SIZE, count - jobs.size)) return null;
    total = count;
    for (const job of response.jobs) {
      const jobId = id(job?.id);
      if (!jobId || jobs.has(jobId) || id(job.run_id) !== runId || job.head_sha !== head ||
          (Object.hasOwn(job, 'run_attempt') && job.run_attempt !== attempt)) return null;
      jobs.set(jobId, job);
    }
    if (jobs.size === total) return jobs;
  }
  return null;
}

// All options come from the trusted caller. getJson reads GitHub API JSON by
// relative path. Only a verified result carries a normalized observation.
export async function readCiJobObservation(options) {
  const { getJson, normalizeCiJobObservation, owner, repo, prNumber, runId, jobId } =
    options ?? {};
  const requestedRun = id(runId);
  const requestedJob = id(jobId);
  if (typeof getJson !== 'function' || typeof normalizeCiJobObservation !== 'function' ||
      typeof owner !== 'string' || !/^[A-Za-z0-9-]+$/.test(owner) ||
      typeof repo !== 'string' || !/^[A-Za-z0-9_.-]+$/.test(repo) ||
      repo === '.' || repo === '..' || !positiveInteger(prNumber) ||
      !requestedRun || !requestedJob) return { status: 'invalid' };

  const fullName = `${owner}/${repo}`;
  const root = `/repos/${fullName}`;
  const prPath = `${root}/pulls/${prNumber}`;
  const runPath = `${root}/actions/runs/${requestedRun}`;
  const checkPrefix = `https://api.github.com${root}/check-runs/`;

  try {
    const currentPr = await getJson(prPath);
    const identity = prIdentity(currentPr, fullName, prNumber);
    if (!identity) return { status: 'invalid' };
    const latestRun = await getJson(runPath);
    const workflowId = id(latestRun?.workflow_id);
    if (workflowId === null) return { status: 'invalid' };
    if (!matchesRun(latestRun, requestedRun, prNumber, identity)) return { status: 'stale' };

    const attempt = latestRun.run_attempt;
    const jobs = await listAttemptJobs(
      getJson, `${runPath}/attempts/${attempt}/jobs`, requestedRun, attempt, identity.head,
    );
    if (!jobs) return { status: 'invalid' };

    const job = jobs.get(requestedJob);
    let check;
    if (job) {
      if (!failed(job)) return { status: 'stale' };
      const url = job.check_run_url;
      const checkId = typeof url === 'string' && url.startsWith(checkPrefix)
        ? id(url.slice(checkPrefix.length))
        : null;
      if (!checkId) return { status: 'invalid' };

      check = await getJson(`${root}/check-runs/${checkId}`);
      if (id(check?.id) !== checkId || check.url !== url) return { status: 'invalid' };
      if (check.head_sha !== identity.head || !failed(check)) return { status: 'stale' };
    }

    const finalPr = prIdentity(await getJson(prPath), fullName, prNumber);
    const finalRun = await getJson(runPath);
    const finalWorkflowId = id(finalRun?.workflow_id);
    if (finalWorkflowId === null) return { status: 'invalid' };
    if (!finalPr || finalPr.prId !== identity.prId || finalPr.repoId !== identity.repoId ||
        finalPr.head !== identity.head || !matchesRun(finalRun, requestedRun, prNumber, identity) ||
        finalRun.run_attempt !== attempt || finalWorkflowId !== workflowId) {
      return { status: 'stale' };
    }
    if (!job) return { status: 'missing' };

    const snapshot = {
      currentPr,
      latestRun,
      attemptJobs: {
        repo_id: identity.repoId,
        run_id: requestedRun,
        run_attempt: attempt,
        jobs: [...jobs.values()],
      },
      checkRead: { repo_id: identity.repoId, check_run: check },
    };
    const observation = Object.hasOwn(options, 'allowedJob')
      ? normalizeCiJobObservation(snapshot, requestedJob, options.allowedJob)
      : normalizeCiJobObservation(snapshot, requestedJob);
    return observation ? { status: 'verified', observation } : { status: 'invalid' };
  } catch {
    return { status: 'unavailable' };
  }
}
