const API_ORIGIN = 'https://api.github.com';
const positiveInteger = (value) => Number.isSafeInteger(value) && value > 0;

function identifier(value) {
  const text = positiveInteger(value) ? String(value) : value;
  return typeof text === 'string' && /^[1-9][0-9]{0,19}$/.test(text) ? text : null;
}

function isCompletedFailure(value) {
  return value?.status === 'completed' && value.conclusion === 'failure';
}

function isCheckRunUrl(value, fullName, checkId) {
  if (typeof value !== 'string') return false;
  try {
    const url = new URL(value);
    return url.href === value &&
      url.href === `${API_ORIGIN}/repos/${fullName}/check-runs/${checkId}`;
  } catch {
    return false;
  }
}

// snapshot は認証済みの読み取りアダプターが取得した応答から構成する。
// currentPr は現在の PR、latestRun は試行を指定せずに取得した最新の run。
// attemptJobs は試行別ジョブ一覧の全ページ、checkRead は別途取得したチェック。
// 両者のスコープは実際に応答を取得したリポジトリとリクエストに基づく。
// 最新性の確認は取得側で行う。
// allowedJob は信頼済みポリシー由来の正規化済み識別子一式。
export function normalizeCiJobObservation(snapshot, selectedJobId, allowedJob) {
  const { currentPr, latestRun, attemptJobs, checkRead } = snapshot ?? {};
  const repoId = identifier(currentPr?.base?.repo?.id);
  const fullName = currentPr?.base?.repo?.full_name;
  const prId = identifier(currentPr?.id);
  const prNumber = currentPr?.number;
  const headSha = currentPr?.head?.sha;
  const runId = identifier(latestRun?.id);
  const attempt = latestRun?.run_attempt;
  const jobId = identifier(selectedJobId);

  if (!repoId || !prId || !runId || !jobId ||
      !positiveInteger(prNumber) || !positiveInteger(attempt) ||
      typeof fullName !== 'string' || !/^[A-Za-z0-9-]+\/[A-Za-z0-9_.-]+$/.test(fullName) ||
      typeof headSha !== 'string' || !/^[0-9a-f]{40}$/.test(headSha)) return null;

  const pullRequests = latestRun.pull_requests;
  if (identifier(latestRun.repository?.id) !== repoId || latestRun.head_sha !== headSha ||
      !Array.isArray(pullRequests) || pullRequests.length !== 1) return null;

  const [linkedPr] = pullRequests;
  if (identifier(linkedPr?.base?.repo?.id) !== repoId || identifier(linkedPr?.id) !== prId ||
      linkedPr?.number !== prNumber || linkedPr?.head?.sha !== headSha) return null;

  if (identifier(attemptJobs?.repo_id) !== repoId || identifier(attemptJobs?.run_id) !== runId ||
      attemptJobs?.run_attempt !== attempt || !Array.isArray(attemptJobs.jobs)) return null;

  const jobs = attemptJobs.jobs.filter((job) => identifier(job?.id) === jobId);
  if (jobs.length !== 1) return null;
  const [job] = jobs;
  if (identifier(job.run_id) !== runId || job.head_sha !== headSha ||
      (Object.hasOwn(job, 'run_attempt') && job.run_attempt !== attempt) ||
      !isCompletedFailure(job)) return null;

  const check = checkRead?.check_run;
  const checkId = identifier(check?.id);
  if (identifier(checkRead?.repo_id) !== repoId || !checkId ||
      !isCheckRunUrl(job.check_run_url, fullName, checkId) ||
      !isCheckRunUrl(check.url, fullName, checkId) ||
      check.head_sha !== headSha || !isCompletedFailure(check)) return null;

  const identity = {
    repo_id: repoId,
    pr_id: prId,
    pr_number: prNumber,
    head_sha: headSha,
    run_id: runId,
    run_attempt: attempt,
    job_id: jobId,
    check_run_id: checkId,
  };
  const workflowId = identifier(latestRun.workflow_id);
  const accepted = workflowId !== null && allowedJob?.workflow_id === workflowId &&
    Object.entries(identity).every(([key, value]) => allowedJob[key] === value);

  // 記録に必要な承認や有効期限は recorder 側の契約で扱う。
  return {
    ...identity,
    job_status: job.status,
    job_conclusion: job.conclusion,
    check_status: check.status,
    check_conclusion: check.conclusion,
    classification: accepted ? 'repairable' : 'unknown',
  };
}
