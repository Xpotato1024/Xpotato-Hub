import assert from "node:assert/strict";
import {randomUUID} from "node:crypto";
import test from "node:test";
import {runGitHubCanary} from "../github-canary.mjs";
import {observeGitHubFailedJob, probeGitHubCI, readGitHubProjectV2} from "./github-readonly.mjs";

const now = 1_800_000_000_000;
const head = "a".repeat(40);
const base = "b".repeat(40);
const token = "ghs_" + randomUUID();

test("ProjectV2 reads one configured node with a parameterized query and keeps its ID on rename", async () => {
  const nodeId = "fixture-project-v2";
  async function read(title) {
    const calls = [];
    const result = await readGitHubProjectV2({nodeId, token, fetchImpl: async (url, init) => {
      calls.push({url, init});
      return Response.json({data: {node: {__typename: "ProjectV2", id: nodeId, title}}});
    }});
    assert.equal(calls.length, 1);
    const [{url, init}] = calls;
    assert.equal(url, "https://api.github.com/graphql");
    assert.equal(init.method, "POST");
    assert.equal(init.redirect, "error");
    assert.equal(init.headers.authorization, "Bearer " + token);
    const {query, variables} = JSON.parse(init.body);
    assert.match(query, /node\(id: \$id\)/);
    assert.doesNotMatch(query, /mutation|items|repositories/);
    assert.deepEqual(variables, {id: nodeId});
    assert.deepEqual(result, {status: "read", project: {
      id: "github-project-v2:" + nodeId, name: title, origin: {kind: "github-project-v2", nodeId},
    }});
    return result.project;
  }
  assert.equal((await read("合成プロジェクト")).id, (await read("改名後")).id);
});

test("ProjectV2 leaves unconfigured, unavailable and ambiguous responses unknown", async () => {
  const nodeId = "fixture-project-v2";
  const node = {__typename: "ProjectV2", id: nodeId, title: "合成プロジェクト"};
  const fixtures = [
    () => { throw new Error(token); },
    () => new Response(null, {status: 403}),
    () => new Response("not-json"),
    () => Response.json({data: {node}, errors: [{message: token}]}),
    () => Response.json({data: {node: null}}),
    () => Response.json({data: {node: {...node, id: "other"}}}),
    () => Response.json({data: {node: {...node, __typename: "Repository"}}}),
    () => Response.json({data: {node: {...node, title: token}}}),
  ];
  for (const fetchImpl of fixtures) {
    assert.deepEqual(await readGitHubProjectV2({nodeId, token, fetchImpl}), {status: "unknown", reason: "unavailable"});
  }
  let called = false;
  const fetchImpl = () => { called = true; };
  assert.deepEqual(await readGitHubProjectV2({nodeId, fetchImpl}), {status: "unknown", reason: "unconfigured"});
  assert.deepEqual(await readGitHubProjectV2({token, fetchImpl}), {status: "unknown", reason: "unconfigured"});
  assert.equal(called, false);
});
const binding = {enabled: true, installationId: 11, repositoryId: 21, ownerId: 31};
const repo = {id: 21, owner: {id: 31}};
const pull = {id: 41, number: 1, state: "open",
  head: {sha: head, ref: "topic", repo}, base: {sha: base, ref: "main", repo}};
const check = (id, appId = 51, conclusion = "success") => (
  {id, head_sha: head, app: {id: appId}, name: "ci", status: "completed", conclusion});
const status = (id, creatorId = 61) => ({id, creator: {id: creatorId}, context: "ci", state: "pending"});
const repoPath = "/repositories/21";
const installationPath = "/installation/repositories";
const pullsPath = repoPath + "/pulls/";
const commitsPath = repoPath + "/commits/" + head;
const checksPath = commitsPath + "/check-runs";
const statusesPath = commitsPath + "/statuses";
const allowed = {total_count: 1, repositories: [repo], repository_selection: "selected"};
const credential = {installationId: 11, token, expiresAt: now + 600_000};

function transport(override = () => undefined) {
  const calls = [];
  const fetchImpl = async (url, options) => {
    calls.push({url: url.href, path: url.pathname, options});
    const supplied = override(url, calls.filter(call => call.path === url.pathname).length);
    if (supplied instanceof Response) return supplied;
    if (supplied !== undefined) return Response.json(supplied);
    if (url.pathname === installationPath) return Response.json(allowed);
    if (url.pathname === repoPath) return Response.json(repo);
    if (url.pathname === pullsPath + "1") return Response.json(pull);
    if (url.pathname === commitsPath + "/check-suites") {
      return Response.json({total_count: 0, check_suites: []});
    }
    if (url.pathname === checksPath) return Response.json({total_count: 0, check_runs: []});
    if (url.pathname === statusesPath) return Response.json([]);
    throw Error("Unexpected request");
  };
  return {fetchImpl, calls};
}

function run(fake, options = {}) {
  return probeGitHubCI({binding, pr: 1, getInstallationToken: async () => credential,
    fetchImpl: fake.fetchImpl, now: () => now, ...options});
}

function assertUncertain(result, reason) {
  assert.equal(result.status, "uncertain");
  assert.equal(result.reason, reason);
  assert.equal(result.pull, null);
  assert.deepEqual(result.checkRuns, []);
  assert.deepEqual(result.commitStatuses, []);
  assert.equal(result.mergeAuthorized, false);
}

test("scoped no-checks observation is fresh, read-only, and leaves policy and workflow plan unknown", async () => {
  const fake = transport();
  const result = await run(fake, {getInstallationToken: async approved => {
    assert.deepEqual(approved, {installationId: 11, repositoryId: 21, ownerId: 31});
    return credential;
  }});
  assert.equal(result.status, "no-checks");
  assert.equal(result.repositoryId, 21);
  assert.equal(result.pull.headSha, head);
  assert.equal(result.pull.baseSha, base);
  assert.equal(result.pull.baseRef, "main");
  assert.equal(result.requiredChecks, "unknown");
  assert.equal(result.testMerge, "not-collected");
  assert.equal(result.mergeQueue, "not-collected");
  assert.equal(result.progress, null);
  assert.equal(result.etaMinutes, null);
  assert.equal(result.mergeAuthorized, false);
  assert.equal(result.expiresAt, now + 300_000);
  assert.deepEqual(fake.calls.map(call => call.path), [installationPath, repoPath, pullsPath + "1",
    commitsPath + "/check-suites", checksPath, statusesPath, pullsPath + "1", installationPath, repoPath]);
  for (const {url, options} of fake.calls) {
    assert.equal(new URL(url).origin, "https://api.github.com");
    assert.equal(options.method, "GET");
    assert.equal(options.redirect, "error");
    assert.equal(options.cache, "no-store");
    assert.ok(options.headers.Authorization === "Bearer " + token);
  }
});

test("both inventories paginate and retain same-name sources and individual outcomes", async () => {
  const fake = transport(url => {
    if (url.pathname === checksPath) {
      assert.equal(url.searchParams.get("filter"), "all");
      const first = url.searchParams.get("page") === "1";
      const next = new URL(url);
      next.searchParams.set("page", "2");
      const skipped = check(71, 51, "skipped");
      return Response.json({total_count: 3, check_runs: first ? [skipped] :
        [check(72, 52, "failure"), {id: 73, head_sha: head, app: {id: 51}, name: "ci",
          status: "queued", conclusion: null}]},
      first ? {headers: {Link: '<' + next.href + '>; rel="next"'}} : {});
    }
    if (url.pathname === statusesPath) {
      const first = url.searchParams.get("page") === "1";
      const next = new URL(url);
      next.searchParams.set("page", "2");
      return Response.json(first ? [status(81)] : [status(82, 62)],
        first ? {headers: {Link: '<' + next.href + '>; rel="next"'}} : {});
    }
  });
  const result = await run(fake);
  assert.equal(result.status, "observed");
  assert.deepEqual(result.checkRuns.map(row => [row.id, row.appId, row.name, row.state, row.conclusion]),
    [[71, 51, "ci", "completed", "skipped"], [72, 52, "ci", "completed", "failure"],
      [73, 51, "ci", "queued", null]]);
  assert.deepEqual(result.commitStatuses.map(row => [row.id, row.creatorId, row.context, row.state]),
    [[81, 61, "ci", "pending"], [82, 62, "ci", "pending"]]);
  assert.equal(result.requiredChecks, "unknown");
  assert.equal(result.mergeAuthorized, false);
});

test("missing pages, duplicate IDs, excessive suites and provider errors discard partial evidence", async () => {
  const cases = [
    ["incomplete-pagination", url => url.pathname === checksPath && {total_count: 2, check_runs: [check(71)]}],
    ["invalid-inventory", url => url.pathname === checksPath &&
      {total_count: 2, check_runs: [check(71), check(71)]}],
    ["incomplete-pagination", url => url.pathname === commitsPath + "/check-suites" &&
      {total_count: 1001, check_suites: [{id: 91}]}],
    ["provider-error", url => url.pathname === checksPath ? {total_count: 1, check_runs: [check(71)]} :
      url.pathname === statusesPath && Response.json({message: token}, {status: 403})],
    ["invalid-inventory", url => url.pathname === checksPath &&
      {total_count: 1, check_runs: [{...check(71), head_sha: base}]}],
  ];
  for (const [reason, response] of cases) {
    assertUncertain(await run(transport(url => response(url) || undefined)), reason);
  }
});

test("the credential stays on the locked origin and validated pagination path", async () => {
  for (const next of ["https://other.invalid/", "https://api.github.com/repositories/22/commits/" + head + "/statuses",
    "https://wrong@api.github.com" + statusesPath, "http://api.github.com" + statusesPath]) {
    const fake = transport(url => url.pathname === statusesPath ? Response.json([status(81)],
      {headers: {Link: '<' + next + '?per_page=100&page=2>; rel="next"'}}) : undefined);
    assertUncertain(await run(fake), "incomplete-pagination");
    assert.equal(fake.calls.length, 6);
  }
  const redirect = transport(() => new Response(null, {status: 302, headers: {Location: "https://other.invalid"}}));
  assertUncertain(await run(redirect), "provider-error");
  assert.equal(redirect.calls.length, 1);
  assert.equal(redirect.calls[0].options.redirect, "error");
});

test("disabled, expired or mismatched credentials never reach GitHub", async () => {
  const fake = transport();
  assertUncertain(await run(fake, {binding: {...binding, enabled: false}}), "binding-required");
  for (const change of [{installationId: 12}, {expiresAt: now}, {token: "not-an-installation-token"}]) {
    assertUncertain(await run(fake, {getInstallationToken: async () => ({...credential, ...change})}),
      "credential-unavailable");
  }
  assert.equal(fake.calls.length, 0);
});

test("installation scope, repo transfer and a cross-repo PR with the same SHA stop the probe", async () => {
  const transferred = {...repo, owner: {id: 32}};
  const other = {...repo, id: 22};
  const cases = [
    ["installation-scope-mismatch", installationPath, {total_count: 2, repositories: [repo, other]}, 1],
    ["installation-scope-mismatch", installationPath, {...allowed, repositories: [transferred]}, 1],
    ["repository-scope-mismatch", repoPath, transferred, 2],
    ["pull-outside-binding", pullsPath + "1", {...pull, base: {...pull.base, repo: other}}, 3],
    ["head-outside-binding", pullsPath + "1", {...pull, head: {...pull.head, repo: other}}, 3],
  ];
  for (const [reason, path, body, reads] of cases) {
    const fake = transport(url => url.pathname === path ? body : undefined);
    assertUncertain(await run(fake), reason);
    assert.equal(fake.calls.length, reads);
  }
  const transferredDuringSync = transport((url, count) =>
    url.pathname === repoPath && count === 2 ? transferred : undefined);
  assertUncertain(await run(transferredDuringSync), "repository-scope-mismatch");
  const removedDuringSync = transport((url, count) =>
    url.pathname === installationPath && count === 2 ? {total_count: 0, repositories: []} : undefined);
  assertUncertain(await run(removedDuringSync), "installation-scope-mismatch");
});

test("head or base retargeting during collection discards evidence and same SHA cannot identify a PR", async () => {
  for (const change of [{head: {...pull.head, sha: "c".repeat(40)}}, {base: {...pull.base, ref: "release"}}]) {
    const fake = transport((url, count) =>
      url.pathname === pullsPath + "1" && count === 2 ? {...pull, ...change} : undefined);
    assertUncertain(await run(fake), "pull-changed");
  }
  const fake = transport(url => url.pathname === pullsPath + "2" ? {...pull, id: 42, number: 2} : undefined);
  const a = await run(fake);
  const b = await run(fake, {pr: 2});
  assert.equal(a.pull.headSha, b.pull.headSha);
  assert.notEqual(a.pull.pullId, b.pull.pullId);
  assert.notEqual(a.pull.number, b.pull.number);
});

test("optional display metadata comes from the stable bound repository and pull", async () => {
  const named = {...repo, name: "example-repo", owner: {...repo.owner, login: "example-owner"}};
  const titled = {...pull, title: "確認用の変更"};
  const fake = transport(url => url.pathname === repoPath ? named :
    url.pathname === pullsPath + "1" ? titled : undefined);
  const observed = await run(fake);
  assert.equal(observed.repositorySlug, "example-owner/example-repo");
  assert.equal(observed.pull.title, titled.title);

  const legacy = await run(transport());
  assert.equal(Object.hasOwn(legacy, "repositorySlug"), false);
  assert.equal(Object.hasOwn(legacy.pull, "title"), false);

  const malformed = transport(url => url.pathname === repoPath ? {...named, name: "../other"} : undefined);
  assertUncertain(await run(malformed), "invalid-repository-slug");
  const renamed = transport((url, count) => url.pathname === repoPath ?
    {...named, name: count === 1 ? named.name : "different"} : undefined);
  assertUncertain(await run(renamed), "repository-changed");
  const retitled = transport((url, count) => url.pathname === pullsPath + "1" ?
    {...titled, title: count === 1 ? titled.title : "変更後"} : undefined);
  assertUncertain(await run(retitled), "pull-changed");
  const sensitive = transport(url => url.pathname === repoPath ? {...named, name: token} :
    url.pathname === pullsPath + "1" ? {...titled, title: token} : undefined);
  const redacted = await run(sensitive);
  assert.equal(redacted.repositorySlug, undefined);
  assert.equal(redacted.pull.title, "[redacted]");
  assert.ok(!JSON.stringify(redacted).includes(token));
});

test("a stale observation has no evidence, even when the provider returned a success", async () => {
  const fake = transport(url => url.pathname === checksPath ? {total_count: 1, check_runs: [check(71)]} : undefined);
  const times = [now, now + 300_000];
  const result = await run(fake, {now: () => times.shift()});
  assert.equal(result.status, "stale");
  assert.equal(result.reason, "observation-stale");
  assert.deepEqual(result.checkRuns, []);
  assert.equal(result.mergeAuthorized, false);
});

test("operator CLI only outputs normalized evidence, never credentials, raw responses or errors", async () => {
  const raw = "provider-private-payload";
  const fake = transport(url => url.pathname === checksPath ? {
    total_count: 1, check_runs: [{...check(71), name: "private " + token, output: {summary: raw}}],
  } : undefined);
  const env = {HUB_GITHUB_CANARY_ENABLED: "1", HUB_GITHUB_INSTALLATION_ID: "11",
    HUB_GITHUB_REPOSITORY_ID: "21", HUB_GITHUB_OWNER_ID: "31", HUB_GITHUB_TOKEN_INSTALLATION_ID: "11",
    HUB_GITHUB_INSTALLATION_TOKEN: token, HUB_GITHUB_TOKEN_EXPIRES_AT: new Date(credential.expiresAt).toISOString()};
  let output = "";
  const io = {env, now: () => now, stdout: {write: text => {output += text;}}, stderr: {write: text => {output += text;}}};
  assert.equal(await runGitHubCanary(["--dry-ci", "1"], {...io, fetchImpl: fake.fetchImpl}), 0);
  assert.equal(JSON.parse(output).checkRuns[0].name, "[redacted]");
  assert.ok(!output.includes(token) && !output.includes(raw));

  output = "";
  assert.equal(await runGitHubCanary(["--dry-ci", "1"], {...io, fetchImpl: async () => {
    throw Error(token + raw);
  }}), 1);
  assertUncertain(JSON.parse(output), "provider-error");
  assert.ok(!output.includes(token) && !output.includes(raw));
});

const failedRunPath = repoPath + "/actions/runs/301";
const attemptJobsPath = failedRunPath + "/attempts/2/jobs";
const workflowRunsPath = repoPath + "/actions/workflows/501/runs";
const jobRepo = {...repo, name: "example-repo", owner: {...repo.owner, login: "example-owner"}};
const failedRun = {id: 301, run_attempt: 2, workflow_id: 501, head_sha: head,
  repository: repo, pull_requests: [pull]};
const listedRun = {...failedRun, event: "pull_request", status: "completed", conclusion: "failure"};
const failedCheck = {...check(401, 51, "failure"),
  url: "https://api.github.com/repos/example-owner/example-repo/check-runs/401"};
const failedJob = {id: 307, run_id: 301, head_sha: head, name: "ci",
  check_run_url: failedCheck.url, status: "completed", conclusion: "failure"};

function failedJobTransport(override = () => undefined) {
  return transport((url, count) => {
    const supplied = override(url.pathname, count);
    if (supplied !== undefined) return supplied;
    if (url.pathname === repoPath) return jobRepo;
    if (url.pathname === failedRunPath) return failedRun;
    if (url.pathname === attemptJobsPath) return {total_count: 2, jobs: [{...failedJob, id: 308}, failedJob]};
    if (url.pathname === workflowRunsPath) return {total_count: 1, workflow_runs: [listedRun]};
    if (url.pathname === checksPath) return {total_count: 2, check_runs: [failedCheck, check(402)]};
  });
}

const actionsCheck = {...failedCheck, app: {...failedCheck.app, slug: "github-actions"},
  details_url: "https://github.com/example-owner/example-repo/actions/runs/301/job/307"};

function ciWithFailedJob(override = () => undefined, candidate = actionsCheck) {
  return failedJobTransport((path, count) => override(path, count) ??
    (path === checksPath ? {total_count: 1, check_runs: [candidate]} :
      path === attemptJobsPath ? {total_count: 1, jobs: [failedJob]} :
      path === statusesPath ? [status(81)] : undefined));
}

test("regular CI makes no optional reads without explicit failed-job opt-in", async () => {
  for (const options of [{}, {includeFailedJob: false}, {includeFailedJob: "true"}]) {
    const fake = ciWithFailedJob();
    const result = await run(fake, options);
    assert.equal(result.status, "observed");
    assert.equal(Object.hasOwn(result, "failedJob"), false);
    assert.deepEqual(fake.calls.map(call => call.path), [installationPath, repoPath, pullsPath + "1",
      commitsPath + "/check-suites", checksPath, statusesPath, pullsPath + "1", installationPath, repoPath]);
  }
});

test("smoke CI skips optional failed-job reads even with opt-in", async () => {
  const slug = "/repos/example-owner/example-repo";
  const branchPath = slug + "/branches/main";
  const rulesPath = slug + "/rules/branches/main";
  const fake = ciWithFailedJob(path => {
    if (path === repoPath) return {...jobRepo, private: false};
    if (path === branchPath) return {name: "main", commit: {sha: base}, protected: false};
    if (path === rulesPath) return [];
  });
  const result = await run(fake, {expectedVisibility: "public", includeFailedJob: true});
  assert.equal(result.status, "observed");
  assert.equal(Object.hasOwn(result, "failedJob"), false);
  assert.deepEqual(fake.calls.map(call => call.path), [installationPath, repoPath, pullsPath + "1",
    branchPath, rulesPath, commitsPath + "/check-suites", checksPath, statusesPath, branchPath, rulesPath,
    pullsPath + "1", installationPath, repoPath]);
});

test("regular CI adds one normalized failed job using four GETs in the existing read session", async () => {
  const fake = ciWithFailedJob();
  let credentialReads = 0;
  const result = await run(fake, {includeFailedJob: true, getInstallationToken: async () => {
    credentialReads++;
    return credential;
  }});
  assert.equal(result.status, "observed");
  assert.equal(result.mergeAuthorized, false);
  assert.equal(credentialReads, 1);
  assert.deepEqual(result.failedJob, {
    repo_id: "21", pr_id: "41", pr_number: 1, head_sha: head,
    run_id: "301", run_attempt: 2, job_id: "307", check_run_id: "401",
    job_status: "completed", job_conclusion: "failure",
    check_status: "completed", check_conclusion: "failure", classification: "unknown",
  });
  assert.deepEqual(fake.calls.map(call => call.path), [installationPath, repoPath, pullsPath + "1",
    commitsPath + "/check-suites", checksPath, statusesPath, pullsPath + "1", installationPath, repoPath,
    failedRunPath, attemptJobsPath, pullsPath + "1", workflowRunsPath]);
  assert.deepEqual([...new URL(fake.calls.at(-1).url).searchParams], [
    ["head_sha", head], ["per_page", "100"], ["page", "1"],
  ]);
  for (const {options} of fake.calls) {
    assert.equal(options.signal, fake.calls[0].options.signal);
    assert.equal(options.method, "GET");
  }
});

test("regular CI keeps its inventories when optional failed-job evidence is unavailable", async () => {
  const newerPass = {...listedRun, id: 302, run_attempt: 1, conclusion: "success"};
  const cases = [
    ["cross-repo details", ciWithFailedJob(undefined, {...actionsCheck,
      details_url: actionsCheck.details_url.replace("/example-repo/", "/other-repo/")}), 0],
    ["unknown attempt job", ciWithFailedJob(path =>
      path === attemptJobsPath ? {total_count: 0, jobs: []} : undefined), 2],
    ["incomplete job page", ciWithFailedJob(path =>
      path === attemptJobsPath ? {total_count: 101, jobs: [failedJob]} : undefined), 2],
    ["oversized job page", ciWithFailedJob(path => path === attemptJobsPath ?
      {total_count: 1, jobs: [failedJob], padding: "x".repeat(1024 * 1024)} : undefined), 2],
    ["old attempt", ciWithFailedJob(path => path === workflowRunsPath ?
      {total_count: 1, workflow_runs: [{...listedRun, run_attempt: 3}]} : undefined), 4],
    ["newer passing run", ciWithFailedJob(path => path === workflowRunsPath ?
      {total_count: 2, workflow_runs: [listedRun, newerPass]} : undefined), 4],
    ["unlinked passing push run", ciWithFailedJob(path => path === workflowRunsPath ?
      {total_count: 2, workflow_runs: [
        {...newerPass, event: "push", pull_requests: []}, listedRun,
      ]} : undefined), 4],
    ["wrong candidate event", ciWithFailedJob(path => path === workflowRunsPath ?
      {total_count: 1, workflow_runs: [{...listedRun, event: "push"}]} : undefined), 4],
    ["unlinked original run", ciWithFailedJob(path => path === workflowRunsPath ?
      {total_count: 1, workflow_runs: [{...listedRun, pull_requests: []}]} : undefined), 4],
    ["incomplete workflow run inventory", ciWithFailedJob(path => path === workflowRunsPath ?
      {total_count: 2, workflow_runs: [listedRun]} : undefined), 4],
    ["workflow run inventory with a link", ciWithFailedJob(path => path === workflowRunsPath ?
      Response.json({total_count: 1, workflow_runs: [listedRun]},
        {headers: {Link: "<https://api.github.com" + workflowRunsPath + '?page=2>; rel="next"'}}) : undefined), 4],
    ["duplicate workflow runs", ciWithFailedJob(path => path === workflowRunsPath ?
      {total_count: 2, workflow_runs: [listedRun, listedRun]} : undefined), 4],
    ["changed PR", ciWithFailedJob((path, count) =>
      path === pullsPath + "1" && count === 3 ? {...pull, state: "closed"} : undefined), 3],
    ["optional timeout", ciWithFailedJob(path => {
      if (path === attemptJobsPath) throw new DOMException("deadline elapsed", "TimeoutError");
    }), 2],
  ];
  for (const [label, fake, extraReads] of cases) {
    const result = await run(fake, {includeFailedJob: true});
    assert.equal(result.status, "observed", label);
    assert.equal(Object.hasOwn(result, "failedJob"), false, label);
    assert.deepEqual(result.checkRuns, [
      {id: 401, appId: 51, name: "ci", state: "completed", conclusion: "failure"},
    ], label);
    assert.deepEqual(result.commitStatuses, [{id: 81, creatorId: 61, context: "ci", state: "pending"}], label);
    assert.equal(result.mergeAuthorized, false, label);
    assert.equal(fake.calls.length, 9 + extraReads, label);
  }
});

function observeJob(fake, selection = {}) {
  return observeGitHubFailedJob({binding, pr: 1, runId: 301, jobId: 307, headSha: head,
    fetchImpl: fake.fetchImpl, now: () => now, getInstallationToken: async () => credential, ...selection});
}

test("observes one failed job by ID and rechecks the current PR and run", async () => {
  const fake = failedJobTransport();
  assert.deepEqual(await observeJob(fake), {
    repo_id: "21", pr_id: "41", pr_number: 1, head_sha: head,
    run_id: "301", run_attempt: 2, job_id: "307", check_run_id: "401",
    job_status: "completed", job_conclusion: "failure",
    check_status: "completed", check_conclusion: "failure", classification: "unknown",
  });
  assert.deepEqual(fake.calls.map(call => call.path), [installationPath, repoPath, pullsPath + "1",
    failedRunPath, attemptJobsPath, commitsPath + "/check-suites", checksPath,
    pullsPath + "1", failedRunPath, installationPath, repoPath]);
  for (const {url, options} of fake.calls) {
    assert.equal(new URL(url).origin, "https://api.github.com");
    assert.equal(options.method, "GET");
    assert.equal(options.redirect, "error");
  }
  assert.equal(new URL(fake.calls[6].url).searchParams.get("filter"), "all");
});

test("discards missing, truncated, or stale job evidence", async () => {
  const cases = [
    ["missing job", attemptJobsPath, 1, {total_count: 0, jobs: []}],
    ["truncated jobs", attemptJobsPath, 1, {total_count: 2, jobs: [failedJob]}],
    ["missing check", checksPath, 1, {total_count: 1, check_runs: [check(402)]}],
    ["truncated checks", checksPath, 1, {total_count: 2, check_runs: [failedCheck]}],
    ["changed PR", pullsPath + "1", 2, {...pull, head: {...pull.head, sha: base}}],
    ["new attempt", failedRunPath, 2, {...failedRun, run_attempt: 3}],
  ];
  for (const [label, path, occurrence, body] of cases) {
    const fake = failedJobTransport((candidate, count) => candidate === path && count === occurrence ? body : undefined);
    assert.equal(await observeJob(fake), null, label);
    assert.equal(fake.calls.at(-1)?.path, path, label);
    assert.equal(fake.calls.filter(call => call.path === path).length, occurrence, label);
  }
});
