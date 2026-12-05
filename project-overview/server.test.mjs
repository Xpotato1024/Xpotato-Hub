import assert from "node:assert/strict";
import { request as httpRequest } from "node:http";
import test from "node:test";
import { createOverviewServer } from "./server.mjs";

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
    assert.match(root.body, /合成デモ/);

    for (const pathname of ["/index.html", "/styles.css", "/app.mjs", "/views.mjs", "/demo.mjs", "/model.mjs", "/layout-check.html", "/layout-check.mjs",
      "/application/progress.mjs", "/application/map-route.mjs", "/overview-check.html", "/overview-check.mjs",
      "/domain/activity.mjs", "/domain/graph.mjs", "/adapters/synthetic.mjs",
      "/domain/history.mjs", "/application/history.mjs", "/ui/history.mjs", "/adapters/history-demo.mjs",
      "/ui/progress.css", "/ui/views.mjs", "/ui/graph.mjs", "/ui/panel.mjs"]) {
      const response = await request(origin, pathname);
      assert.equal(response.status, 200, pathname);
      if (pathname === "/styles.css") {
        assert.match(response.body, /^\/\*! tailwindcss v4\.3\.5\b/);
      }
    }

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
      assert.match(headers["content-security-policy"], /connect-src 'none'/, pathname);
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
        assert.ok(["codex", "claude", "gemini"].includes(run.provider));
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
