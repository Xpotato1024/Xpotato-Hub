// Independent of PR history, runner registrations, heartbeats and mock approvals.
const plans = [
  ["repo-hub", "HUB-021", 21, "failure"],
  ["repo-hub", "HUB-024", 24, "running"],
  ["repo-hub", "HUB-025", 122, "queued"],
  ["repo-hub", "HUB-027", 27, "failure"],
  ["repo-hub", "HUB-028", 28, "running"],
  ["repo-viewer", "VIEW-012", 122, "success"],
  ["repo:viewer:sim", "task:viewer:sim:pr:122", 122, "handoff"],
  ["repo:viewer:device", "task:viewer:device:pr:122", 122, "success"],
  ["repo:viewer:paper", "task:viewer:paper:pr:126", 126, "required"],
  ["repo-hub", "HUB-026", 26, "excluded"],
];

export function syntheticCI(start, now) {
  const targets = [], snapshots = [], remediations = [], history = [], reviewDecisions = [];
  for (const [index, [repositoryId, taskId, pr, scenario]] of plans.entries()) {
    const sha = (index + 1).toString(16).repeat(40);
    const target = {source:"synthetic-actions", taskId, repositoryId, pr, revision:"pr-head",
      sha, headSha:sha, baseSha:"b".repeat(40), workflow:"overview-tests", runId:`demo-${index}`, attempt:1,
      snapshotVersion:1};
    targets.push(target);
    if (taskId === "HUB-027") reviewDecisions.push({
      source:"synthetic-review", taskId, repositoryId, pr, revision:target.revision, sha,
      decision:"changes", observedAt:start - 10_000,
    });
    if (scenario === "required" || scenario === "excluded") {
      target.runId = null;
      target.attempt = null;
      if (scenario === "excluded") target.workflow = "sync-tests";
      target.policy = scenario === "required" ? {source:"synthetic-policy", requiredJobs:["tests"]} :
        {source:"synthetic-policy", applicable:false};
      continue;
    }
    let status = scenario;
    let observedAt = start - (repositoryId === "repo:viewer:device" ? 20_000 : 30_000);
    if (scenario === "handoff") {
      if (now < start + 20_000) continue;
      status = now < start + 40_000 ? "queued" : "running";
      target.snapshotVersion = status === "queued" ? 1 : 2;
      observedAt = start + (status === "queued" ? 20_000 : 40_000);
    }
    const jobs = [{id:"tests", name:"テスト", status, at:observedAt}];
    if (taskId === "VIEW-012") jobs.push({id:"layout", name:"画面検証", status:"skipped", at:observedAt});
    if (taskId === "HUB-024") {
      jobs.unshift({id:"lint", name:"静的解析", status:"success", at:observedAt - 5_000});
      for (const [id, name] of [["build","ビルド"], ["layout","画面検証"], ["report","レポート"]]) {
        jobs.push({id, name, status:"queued", at:observedAt});
      }
    }
    const startedAt = status === "queued" ? null : observedAt - 30_000;
    const shape = jobs.map(job => job.id).join("/");
    snapshots.push({...target, version:target.snapshotVersion, status, shape, startedAt, observedAt,
      completedAt:["success", "failure"].includes(status) ? observedAt : null,
      inventoryComplete:taskId !== "HUB-028", jobIds:jobs.map(job => job.id), jobs});
    if (taskId === "HUB-027") remediations.push({source:"synthetic-agent", kind:"remediation-started",
      target, jobId:"tests", at:observedAt + 5_000});
    if (taskId === "HUB-024") {
      for (const [i, minutes] of [5, 6, 8].entries()) {
        const completedAt = start - (i + 1) * 86_400_000;
        history.push({source:target.source, repositoryId, workflow:target.workflow, revision:target.revision, shape,
          runId:`past-${i}`, status:"success", startedAt:completedAt - minutes * 60_000, completedAt});
      }
    }
  }
  return {targets, snapshots, remediations, history, reviewDecisions};
}
