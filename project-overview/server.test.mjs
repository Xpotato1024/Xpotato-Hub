import assert from "node:assert/strict";
import { request as httpRequest } from "node:http";
import test from "node:test";
import { createGitHubReviewReader, createOverviewRequestHandler, createOverviewServer } from "./server.mjs";

function listen(server) {
  return new Promise((resolve, reject) => {
    const onError = (error) => {
      server.off("listening", onListening);
      reject(error);
    };
    const onListening = () => {
      server.off("error", onError);
      const address = server.address();
      assert.ok(address && typeof address === "object");
      resolve(`http://127.0.0.1:${address.port}`);
    };
    server.once("error", onError);
    server.once("listening", onListening);
    server.listen(0, "127.0.0.1");
  });
}

function close(server) {
  if (!server.listening) return Promise.resolve();
  return new Promise((resolve, reject) => {
    server.close((error) => error ? reject(error) : resolve());
  });
}

async function withServer(run, options) {
  const server = createOverviewServer(options);
  try {
    const origin = await listen(server);
    return await run(origin);
  } finally {
    await close(server);
  }
}

function request(origin, pathname, { method = "GET", headers = {} } = {}) {
  const { port } = new URL(origin);
  return new Promise((resolve, reject) => {
    const req = httpRequest({
      hostname: "127.0.0.1",
      port: Number(port),
      path: pathname,
      method,
      headers,
      agent: false,
    }, (res) => {
      const chunks = [];
      res.on("data", (chunk) => chunks.push(chunk));
      res.on("error", reject);
      res.on("end", () => resolve({
        status: res.statusCode,
        headers: res.headers,
        body: Buffer.concat(chunks).toString("utf8"),
      }));
    });
    req.on("error", reject);
    req.end();
  });
}

test("serves only the browser asset allowlist and supports GET/HEAD", async () => {
  await withServer(async (origin) => {
    const root = await request(origin, "/");
    assert.equal(root.status, 200);
    assert.match(root.headers["content-type"], /^text\/html; charset=utf-8$/);
    assert.match(root.body, /<!doctype html>/i);

    for (const pathname of ["/index.html", "/styles.css", "/app.mjs", "/views.mjs", "/demo.mjs", "/model.mjs", "/layout-check.html", "/layout-check.mjs",
      "/application/progress.mjs", "/application/map-route.mjs", "/overview-check.html", "/overview-check.mjs",
      "/domain/activity.mjs", "/domain/graph.mjs", "/adapters/synthetic.mjs",
      "/domain/history.mjs", "/application/history.mjs", "/application/ui-source.mjs", "/review-check-link.mjs",
      "/ui/history.mjs", "/adapters/history-demo.mjs", "/adapters/ui-fixture.mjs",
      "/ui/progress.css", "/ui/views.mjs", "/ui/agent-checkpoints.mjs", "/ui/task-progress.mjs", "/ui/graph.mjs", "/ui/panel.mjs"]) {
      const response = await request(origin, pathname);
      assert.equal(response.status, 200, pathname);
      if (pathname === "/styles.css") {
        assert.match(response.body, /^\/\*! tailwindcss v4\.3\.5\b/);
      }
    }

    const reviewCss = await request(origin, "/ui/github-review.css");
    assert.equal(reviewCss.status, 200);
    assert.equal(reviewCss.headers["content-type"], "text/css; charset=utf-8");

    const head = await request(origin, "/styles.css", { method: "HEAD" });
    assert.equal(head.status, 200);
    assert.equal(head.body, "");
    assert.ok(Number(head.headers["content-length"]) > 0);
    assert.equal(root.headers["access-control-allow-origin"], undefined);
  });
});

test("map, review and browser fixtures load their transitive assets from loopback", async () => {
  await withServer(async origin => {
    const pending = new Set(["/index.html", "/review.html", "/integration-check.html", "/layout-check.html",
      "/branch-check.html", "/overview-check.html", "/zoom-check.html", "/navigation-check.html"]);
    for (const pathname of pending) {
      const {status, headers, body} = await request(origin, pathname);
      assert.equal(status, 200, pathname);
      const connectPolicy = ["/index.html", "/work.html", "/review.html"].includes(pathname)
        ? /connect-src 'self';/ : /connect-src 'none';/;
      assert.match(headers["content-security-policy"], connectPolicy, pathname);
      const refs = pathname.endsWith(".html")
        ? body.matchAll(/<(?:link|script)\b[^>]+?(?:src|href)=["']([^"']+)["']/g)
        : body.matchAll(/\b(?:import|export)\s+(?:(?:[^"'();]+?)\s+from\s+)?["']([^"']+)["']/g);
      for (const [,ref] of refs) {
        if (ref === "data:,") continue;
        const url = new URL(ref, origin + pathname);
        assert.equal(url.origin, origin, ref);
        pending.add(url.pathname);
      }
    }
  });
});

test("serves the standalone browser fixture and its embedded page with compatible local policies", async () => {
  await withServer(async origin => {
    const page = "/simulation/ui/index.html";
    const fixture = await request(origin, "/simulation/ui/layout-check.html");
    const script = await request(origin, "/simulation/ui/layout-check.js");
    const standalone = await request(origin, page);
    for (const response of [fixture, script, standalone]) {
      assert.equal(response.status, 200);
      assert.match(response.headers["content-security-policy"], /connect-src 'none'/);
    }
    assert.match(fixture.body, /<script[^>]*src="\.\/layout-check\.js"/);
    assert.match(fixture.headers["content-security-policy"], /script-src 'self';/);
    assert.match(standalone.body, /<script type="importmap">/);
    assert.match(standalone.headers["content-security-policy"], /script-src 'unsafe-inline' data:;/);
    const cached = await request(origin, page, {headers: {"if-none-match": standalone.headers.etag}});
    assert.equal(cached.status, 304);
    assert.equal(cached.headers["content-security-policy"], standalone.headers["content-security-policy"]);
  });
});

test("normal standalone source is fixture-only at the exact same-origin path", async () => {
  await withServer(async origin => {
    const source = await request(origin, "/ui-source.json");
    assert.equal(source.status, 200);
    assert.deepEqual(JSON.parse(source.body), {version: 1, source: "fixture"});
    assert.equal((await request(origin, "/api/tasks")).status, 404);
    assert.equal((await request(origin, "/adapters/ui-fixture.mjs")).status, 200);
    assert.equal(source.headers["cache-control"], "no-store");
    assert.equal(source.headers["access-control-allow-origin"], undefined);
    const head = await request(origin, "/ui-source.json", {method: "HEAD"});
    assert.equal(head.status, 200);
    assert.equal(head.body, "");
    const post = await request(origin, "/ui-source.json", {method: "POST"});
    assert.equal(post.status, 405);
    assert.equal(post.headers.allow, "GET, HEAD");
    for (const pathname of ["/ui-source.json?switch=local", "/%75i-source.json"]) {
      assert.notEqual((await request(origin, pathname)).status, 200, pathname);
    }
    for (const headers of [{origin: "http://evil.example"}, {"sec-fetch-site": "cross-site"}]) {
      assert.equal((await request(origin, "/ui-source.json", {headers})).status, 403);
    }
    for (const pathname of ["/", "/index.html", "/work.html"]) {
      assert.match((await request(origin, pathname)).headers["content-security-policy"], /connect-src 'self';/);
    }
  });
});

test("rejects unlisted paths, invalid Host values, and methods beyond GET/HEAD", async () => {
  await withServer(async (origin) => {
    for (const pathname of ["/ADR.md", "/server.mjs", "/brief.txt", "/api/private", "/../ADR.md",
      "/adapters/history-sqlite.mjs", "/adapters/history-schema.sql"]) {
      const response = await request(origin, pathname);
      assert.equal(response.status, 404, pathname);
      assert.equal(response.headers["access-control-allow-origin"], undefined);
    }

    const encodedPath = await request(origin, "/%2e%2e/ADR.md");
    assert.equal(encodedPath.status, 400);

    const invalidHost = await request(origin, "/", { headers: { host: "example.com" } });
    assert.equal(invalidHost.status, 400);
    assert.equal(invalidHost.headers["access-control-allow-origin"], undefined);

    const post = await request(origin, "/", { method: "POST" });
    assert.equal(post.status, 405);
    assert.equal(post.headers.allow, "GET, HEAD");
    assert.equal(post.headers["access-control-allow-origin"], undefined);
  });
});

test("projects bounded run, plan, Actions and PR sources through loopback", async () => {
  let clockNow = 10_000;
  await withServer(async (origin) => {
    const readAt = async (elapsedSeconds) => {
      clockNow = 10_000 + elapsedSeconds * 1_000;
      const response = await request(origin, "/api/demo.json");
      assert.equal(response.status, 200);
      assert.match(response.headers["content-type"], /^application\/json; charset=utf-8$/);
      assert.equal(response.headers["access-control-allow-origin"], undefined);
      return JSON.parse(response.body);
    };
    const taskById = payload => Object.fromEntries(payload.tasks.map(task => [task.id, task]));
    const runById = (task, runId) => task.activity.runs.find(run => run.runId === runId);

    const initial = await readAt(0);
    assert.deepEqual(Object.keys(initial).sort(), ["demo", "edges", "label", "now", "projects", "repositories", "tasks"]);
    assert.equal(initial.demo, true);
    assert.match(initial.label, /合成データ/);
    assert.ok(Number.isSafeInteger(initial.now));
    assert.ok(Array.isArray(initial.projects));
    assert.ok(Array.isArray(initial.repositories));
    assert.ok(Array.isArray(initial.edges));

    for (const task of initial.tasks) {
      assert.deepEqual(Object.keys(task).sort(), ["actions", "activity", "ci", "code", "edgesKnown", "gitBranch", "id", "projectId", "repositoryId", "review", "title"]);
      assert.deepEqual(Object.keys(task.activity).sort(), ["kind", "plan", "runs"]);
      assert.ok(["active", "approval", "waiting", "stale", "unknown"].includes(task.activity.kind));
      assert.ok(task.activity.plan === null || ["planned", "waiting"].includes(task.activity.plan.status));
      assert.ok(Array.isArray(task.activity.runs));
      for (const run of task.activity.runs) {
        assert.deepEqual(Object.keys(run).sort(), ["alias", "connection", "freshness", "location", "observedAt", "parentAlias", "parentRunKey", "phase", "provider", "registrationKey", "runId", "runKey", "runner", "sessionId", "status", "tool"]);
        assert.ok(["codex", "claude", "gemini", "local"].includes(run.provider));
        assert.ok(run.alias && run.tool && run.runKey && run.sessionId);
        assert.ok(["fresh", "disconnected", "expired", "awaiting-heartbeat"].includes(run.freshness));
        assert.ok(run.observedAt === null || Number.isSafeInteger(run.observedAt));
        assert.ok([null, "LLM-01", "WS-01", "クラウド"].includes(run.runner));
      }
      if (task.review !== null) {
        assert.deepEqual(Object.keys(task.review).sort(), ["ci", "ciStatus", "observedAt", "pr", "repositoryId"]);
        assert.ok(task.review.observedAt === null || Number.isSafeInteger(task.review.observedAt));
      }
      if (task.actions !== null) {
        assert.deepEqual(Object.keys(task.actions).sort(), ["checkName", "observedAt", "pr", "repositoryId", "source", "status"]);
        assert.ok(task.actions.observedAt === null || Number.isSafeInteger(task.actions.observedAt));
      }
    }
    for (const edge of initial.edges) {
      assert.deepEqual(Object.keys(edge).sort(), ["certainty", "from", "id", "kind", "reason", "satisfied", "source", "to"]);
    }
    const unmapped = initial.edges.find(edge => edge.to === "HUB-028");
    assert.equal(unmapped.from, null);
    assert.equal(unmapped.satisfied, null);

    let byId = taskById(initial);
    const hub024 = byId["HUB-024"];
    assert.equal(hub024.activity.kind, "active");
    assert.equal(runById(hub024, "run-hub024-llm-01").runner, "LLM-01");
    assert.equal(runById(hub024, "run-hub024-llm-01").phase, "実装中");
    assert.equal(runById(hub024, "run-hub024-llm-01").freshness, "fresh");
    assert.equal(runById(hub024, "run-hub024-ws-01").runner, "WS-01");
    assert.equal(runById(hub024, "run-hub024-ws-01").phase, "テスト中");
    assert.equal(runById(hub024, "run-hub024-ws-01").freshness, "fresh");
    assert.equal(hub024.actions.status, "running");
    assert.deepEqual(hub024.ci.progress, {done:1, total:5, passed:1});
    assert.equal(hub024.ci.etaMinutes, 5);
    assert.equal(hub024.actions.repositoryId, "repo-hub");
    assert.equal(byId["HUB-026"].activity.kind, "active");
    assert.equal(runById(byId["HUB-026"], "run-hub026-ws-01").freshness, "fresh");
    assert.equal(byId["HUB-025"].activity.kind, "waiting");
    assert.equal(byId["HUB-025"].actions.status, "queued");
    assert.equal(byId["HUB-025"].review.pr, "#122");
    assert.equal(byId["HUB-025"].review.repositoryId, "repo-hub");
    assert.equal(byId["HUB-025"].review.ciStatus, "queued");
    assert.equal(byId["HUB-027"].activity.kind, "stale");
    const hub027SeenAt = runById(byId["HUB-027"], "run-hub027-ws-last").observedAt;
    assert.ok(Number.isSafeInteger(hub027SeenAt));
    assert.equal(byId["HUB-028"].activity.kind, "unknown");
    assert.deepEqual(byId["HUB-028"].activity.runs, []);
    assert.equal(byId["HUB-028"].review, null);
    assert.equal(byId["HUB-028"].actions.status, "running");
    assert.equal(byId["VIEW-012"].review.pr, "#122");
    assert.equal(byId["VIEW-012"].review.repositoryId, "repo-viewer");
    assert.equal(byId["VIEW-012"].review.ciStatus, "success");
    const localRun = runById(byId["VIEW-012"], "run-view012-llm-01");
    assert.equal(localRun.provider, "local");
    assert.equal(localRun.alias, "ローカル");

    const sim = byId["task:viewer:sim:pr:122"];
    const device = byId["task:viewer:device:pr:122"];
    const paper = byId["task:viewer:paper:pr:126"];
    assert.equal(sim.projectId, device.projectId);
    assert.equal(sim.review.pr, "#122");
    assert.equal(device.review.pr, "#122");
    assert.notEqual(sim.review.repositoryId, device.review.repositoryId);
    assert.deepEqual(initial.edges.filter(edge => edge.to === paper.id && edge.certainty === "confirmed").map(edge => [edge.from, edge.satisfied]), [[sim.id, false]]);
    assert.ok(initial.edges.some(edge => edge.to === paper.id && edge.from === device.id && edge.certainty === "candidate"));

    const disconnected = taskById(await readAt(30))["HUB-024"];
    assert.equal(disconnected.activity.kind, "active");
    assert.equal(runById(disconnected, "run-hub024-llm-01").phase, "実装中");
    assert.equal(runById(disconnected, "run-hub024-llm-01").freshness, "fresh");
    assert.equal(runById(disconnected, "run-hub024-ws-01").freshness, "disconnected");
    assert.equal(runById(disconnected, "run-hub024-ws-01").observedAt, initial.now + 15_000);
    assert.equal(runById(disconnected, "run-hub024-llm-01").observedAt, initial.now + 30_000);
    assert.deepEqual(disconnected.actions, hub024.actions);

    byId = taskById(await readAt(60));
    const withCloud = byId["HUB-024"];
    assert.equal(runById(withCloud, "run-hub024-llm-01").freshness, "fresh");
    assert.equal(runById(withCloud, "run-hub024-cloud-01").runner, "クラウド");
    assert.equal(runById(withCloud, "run-hub024-cloud-01").freshness, "fresh");
    assert.equal(runById(withCloud, "run-hub024-ws-01").freshness, "disconnected");

    const beforeReconnect = taskById(await readAt(115))["HUB-024"];
    assert.equal(runById(beforeReconnect, "run-hub024-ws-01").freshness, "awaiting-heartbeat");
    assert.equal(runById(beforeReconnect, "run-hub024-ws-01").observedAt, initial.now + 15_000);
    byId = taskById(await readAt(120));
    const reconnected = byId["HUB-024"];
    assert.equal(runById(reconnected, "run-hub024-ws-01").freshness, "fresh");
    assert.equal(runById(reconnected, "run-hub024-ws-01").observedAt, initial.now + 120_000);
    assert.equal(runById(byId["HUB-027"], "run-hub027-ws-last").observedAt, hub027SeenAt);
  }, { clock: () => clockNow });
});

const reviewPath = "/api/github-review?pr=7";
const reviewHeaders = {"X-Hub-Review": "1"};
const reviewNow = Date.UTC(2026, 0, 1);
const fixtureToken = "ghs_" + "fixture-token";
const reviewEnv = {
  HUB_GITHUB_LIVE_REVIEW_ENABLED: "1", HUB_GITHUB_CANARY_ENABLED: "1",
  HUB_GITHUB_INSTALLATION_ID: "3", HUB_GITHUB_REPOSITORY_ID: "5", HUB_GITHUB_OWNER_ID: "9",
  HUB_GITHUB_TOKEN_INSTALLATION_ID: "3", HUB_GITHUB_INSTALLATION_TOKEN: fixtureToken,
  HUB_GITHUB_TOKEN_EXPIRES_AT: new Date(reviewNow + 60_000).toISOString(),
};

function assertPrivateReviewResponse(response, status) {
  assert.equal(response.status, status);
  assert.equal(response.headers["cache-control"], "no-store");
  assert.equal(response.headers["access-control-allow-origin"], undefined);
  assert.equal(response.headers.etag, undefined);
  assert.ok(!response.body.includes(fixtureToken));
}

test("live GitHub review requires both opt-ins and rejects invalid requests before contacting GitHub", async () => {
  let calls = 0;
  const fetchImpl = async () => { calls++; throw new Error(fixtureToken); };
  for (const flag of ["HUB_GITHUB_LIVE_REVIEW_ENABLED", "HUB_GITHUB_CANARY_ENABLED"]) {
    await withServer(async origin => {
      assertPrivateReviewResponse(await request(origin, reviewPath, {headers: reviewHeaders}), 404);
    }, {env: {...reviewEnv, [flag]: "0"}, fetchImpl, clock: () => reviewNow});
  }
  await withServer(async origin => {
    for (const path of ["/api/github-review", reviewPath + "&pr=8", reviewPath + "&repo=other",
      reviewPath + "&", "/api/github-review?pr=07", "/api/github-review?pr=%37",
      "/api/github-review?pr=9007199254740992"]) {
      assertPrivateReviewResponse(await request(origin, path, {headers: reviewHeaders}), 400);
    }
    for (const method of ["HEAD", "POST", "OPTIONS"]) {
      const response = await request(origin, reviewPath, {method, headers: reviewHeaders});
      assertPrivateReviewResponse(response, 405);
      assert.equal(response.headers.allow, "GET");
    }
    for (const headers of [{}, {"X-Hub-Review": "0"}, {...reviewHeaders, origin: "null"},
      {...reviewHeaders, origin: "http://localhost:" + new URL(origin).port},
      {...reviewHeaders, "Sec-Fetch-Site": "same-site"}, {...reviewHeaders, "Sec-Fetch-Site": "cross-site"}]) {
      assertPrivateReviewResponse(await request(origin, reviewPath, {headers}), 403);
    }
    assertPrivateReviewResponse(await request(origin, reviewPath,
      {headers: {...reviewHeaders, host: "outside.invalid"}}), 400);
    const page = await request(origin, "/review.html?source=github&pr=7");
    assert.match(page.headers["content-security-policy"], /connect-src 'self';/);
    const cached = await request(origin, "/review.html?source=github&pr=7",
      {headers: {"if-none-match": page.headers.etag}});
    assert.equal(cached.status, 304);
    assert.equal(cached.headers["content-security-policy"], page.headers["content-security-policy"]);
  }, {env: reviewEnv, fetchImpl, clock: () => reviewNow});
  assert.equal(calls, 0);
});

test("live review projects scoped observations and suppresses provider errors", async () => {
  const repo = {id: 5, owner: {id: 9, login: "example-owner"}, name: "example-repo"};
  const headSha = "a".repeat(40);
  const baseSha = "b".repeat(40);
  const pull = {id: 17, number: 7, title: "確認用の変更", state: "open",
    head: {repo, ref: "topic", sha: headSha}, base: {repo, ref: "main", sha: baseSha}};
  let mode = "observed";
  let calls = 0;
  const fetchImpl = async (url, options) => {
    calls++;
    assert.equal(url.origin, "https://api.github.com");
    assert.equal(options.method, "GET");
    assert.equal(options.redirect, "error");
    if (mode === "error") throw new Error("upstream details " + fixtureToken);
    switch (url.pathname) {
      case "/installation/repositories": return Response.json({total_count: 1, repositories: [repo]});
      case "/repositories/5": return Response.json(repo);
      case "/repositories/5/pulls/7": return Response.json(pull);
      case `/repositories/5/commits/${headSha}/check-suites`:
        return Response.json({total_count: 0, check_suites: []});
      case `/repositories/5/commits/${headSha}/check-runs`: {
        const check_runs = mode === "empty" ? [] : ["success", "failure", "skipped", null].map((conclusion, index) => ({
          id: index + 1, app: {id: 1}, head_sha: headSha, name: `check-${index}`,
          status: conclusion === null ? "queued" : "completed", conclusion,
        }));
        return Response.json({total_count: check_runs.length, check_runs});
      }
      case `/repositories/5/commits/${headSha}/statuses`:
        return Response.json(mode === "empty" ? [] : [{id: 3, creator: {id: 1}, context: fixtureToken, state: "pending"}]);
      default: throw new Error("Unexpected provider request");
    }
  };
  await withServer(async origin => {
    const read = () => request(origin, reviewPath, {headers: {...reviewHeaders, origin, "Sec-Fetch-Site": "same-origin"}});
    const observed = await read();
    assertPrivateReviewResponse(observed, 200);
    assert.deepEqual(JSON.parse(observed.body), {
      status: "observed", number: 7, title: pull.title, repository: "example-owner/example-repo",
      installationId: 3, repositoryId: 5, ownerId: 9, pullId: 17,
      baseRef: "main", baseSha, headRef: "topic", headSha, observedAt: reviewNow,
      ciTarget: "pr-head", expiresAt: reviewNow + 60_000,
      checks: ["success", "failure", "skipped", "pending"].map((status, index) => ({name: `check-${index}`, status}))
        .concat({name: "[redacted]", status: "pending"}),
    });
    mode = "empty";
    const empty = await read();
    assertPrivateReviewResponse(empty, 200);
    assert.equal(JSON.parse(empty.body).status, "no-checks");
    assert.deepEqual(JSON.parse(empty.body).checks, []);
    mode = "error";
    const beforeFailure = calls;
    const failed = await read();
    assertPrivateReviewResponse(failed, 503);
    assert.deepEqual(JSON.parse(failed.body), {status: "unavailable"});
    assert.equal(calls, beforeFailure + 1);
  }, {env: reviewEnv, fetchImpl, clock: () => reviewNow});
});

test("manual GitHub review requires host opt-in and a detail request before reading Actions", async () => {
  const slug = "example-owner/example-repo";
  const repo = {id: 5, owner: {id: 9, login: "example-owner"}, name: "example-repo",
    full_name: slug, private: false};
  const headSha = "a".repeat(40);
  const baseSha = "b".repeat(40);
  const pull = {id: 17, number: 7, title: "Fixture pull", state: "open",
    head: {repo, ref: "topic", sha: headSha}, base: {repo, ref: "main", sha: baseSha}};
  const repoPath = "/repositories/5";
  const runPath = repoPath + "/actions/runs/301";
  const jobsPath = runPath + "/attempts/2/jobs";
  const checkPath = repoPath + "/check-runs/401";
  const inventoryPath = repoPath + "/actions/workflows/501/runs";
  const failure = {status: "completed", conclusion: "failure", head_sha: headSha};
  const check = {...failure, id: 401, name: "ci", app: {id: 51, slug: "github-actions"},
    url: "https://api.github.com/repos/" + slug + "/check-runs/401",
    details_url: "https://github.com/" + slug + "/actions/runs/301/job/307"};
  const job = {...failure, id: 307, run_id: 301, check_run_url: check.url};
  const run = {id: 301, run_attempt: 2, workflow_id: 501, head_sha: headSha,
    repository: repo, pull_requests: [pull], event: "pull_request"};
  const fixtures = new Map([
    ["/installation/repositories", {total_count: 1, repositories: [repo]}],
    [repoPath, repo],
    [repoPath + "/pulls/7", pull],
    [repoPath + "/commits/" + headSha + "/check-suites", {total_count: 0, check_suites: []}],
    [repoPath + "/commits/" + headSha + "/check-runs", {total_count: 1, check_runs: [check]}],
    [repoPath + "/commits/" + headSha + "/statuses", []],
    ["/repos/" + slug + "/branches/main", {name: "main", commit: {sha: baseSha}, protected: false}],
    ["/repos/" + slug + "/rules/branches/main", []],
    [runPath, run],
    [jobsPath, {total_count: 1, jobs: [job]}],
    [checkPath, check],
    [inventoryPath, {total_count: 1, workflow_runs: [run]}],
  ]);
  async function read({optIn, detail = "failed-job", denied = false, intake = false,
    expectedVisibility, remoteAddress = "127.0.0.1"} = {}) {
    const paths = [];
    const env = optIn ? {...reviewEnv, HUB_GITHUB_LIVE_REVIEW_FAILED_JOB: "1"} : reviewEnv;
    const fetchImpl = async (url, options) => {
      assert.equal(url.origin, "https://api.github.com");
      assert.equal(options.method, "GET");
      assert.equal(options.redirect, "error");
      paths.push(url.pathname);
      if (denied && url.pathname === jobsPath) return new Response(null, {status: 403});
      assert.ok(fixtures.has(url.pathname), url.pathname);
      return Response.json(fixtures.get(url.pathname));
    };
    const clock = () => reviewNow;
    const readReview = createGitHubReviewReader(env, fetchImpl, clock, slug, expectedVisibility, intake);
    const handler = createOverviewRequestHandler({clock, readReview});
    const res = {headers: {}, setHeader(key, value) { this.headers[key.toLowerCase()] = value; },
      end(bytes) { this.body = bytes.toString("utf8"); }};
    await handler({method: "GET", url: reviewPath, resume() {},
      socket: {remoteAddress, localPort: 4173},
      headers: {host: "127.0.0.1:4173", "x-hub-review": "1", "x-hub-review-detail": detail}}, res);
    assertPrivateReviewResponse({status: res.statusCode, body: res.body, headers: res.headers},
      remoteAddress === "127.0.0.1" ? 200 : 403);
    return {body: JSON.parse(res.body), extraPaths: paths.filter(path =>
      path.startsWith(repoPath + "/actions/") || path === checkPath)};
  }

  const baseline = await read();
  assert.equal(baseline.body.status, "observed");
  assert.deepEqual(baseline.body.checks, [{name: "ci", status: "failure"}]);
  assert.equal(Object.hasOwn(baseline.body, "failedJob"), false);
  assert.deepEqual(baseline.extraPaths, []);
  assert.deepEqual(await read({optIn: true, detail: null}), baseline);
  assert.deepEqual(await read({optIn: true, detail: "other"}), baseline);
  assert.deepEqual(await read({optIn: true}), {body: {...baseline.body, failedJob: {runId: "301", jobId: "307"}},
    extraPaths: [runPath, jobsPath, checkPath, inventoryPath, runPath]});
  assert.deepEqual(await read({optIn: true, denied: true}), {body: baseline.body, extraPaths: [runPath, jobsPath]});
  assert.deepEqual(await read({optIn: true, intake: true}),
    {body: {...baseline.body, pullState: "open"}, extraPaths: []});
  const smoke = await read({expectedVisibility: "public"});
  assert.deepEqual(await read({optIn: true, expectedVisibility: "public"}), smoke);
  assert.deepEqual(smoke.extraPaths, []);
  assert.deepEqual(await read({optIn: true, remoteAddress: "192.0.2.1"}),
    {body: {status: "unavailable"}, extraPaths: []});
});

test("uses a five-second synthetic clock bucket and honors If-None-Match", async () => {
  let clockNow = 10_000;
  await withServer(async (origin) => {
    const first = await request(origin, "/api/demo.json");
    assert.equal(first.status, 200);
    const originalTag = first.headers.etag;
    assert.ok(originalTag);

    clockNow += 4_999;
    const sameBucket = await request(origin, "/api/demo.json", { headers: { "if-none-match": originalTag } });
    assert.equal(sameBucket.status, 304);
    assert.equal(sameBucket.body, "");
    assert.equal(sameBucket.headers.etag, originalTag);

    clockNow += 1;
    const nextBucket = await request(origin, "/api/demo.json", { headers: { "if-none-match": originalTag } });
    assert.equal(nextBucket.status, 200);
    assert.notEqual(nextBucket.headers.etag, originalTag);
    assert.equal(nextBucket.headers["access-control-allow-origin"], undefined);
  }, { clock: () => clockNow });
});
