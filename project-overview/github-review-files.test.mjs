import assert from "node:assert/strict";
import {once} from "node:events";
import {request} from "node:http";
import test from "node:test";
import {createOverviewServer} from "./server.mjs";

const clock = () => Date.UTC(2026, 11, 5);
const token = "ghs_review_files_fixture";
const env = {
  HUB_GITHUB_CANARY_ENABLED: "1",
  HUB_GITHUB_LIVE_REVIEW_ENABLED: "1",
  HUB_GITHUB_INSTALLATION_ID: "10",
  HUB_GITHUB_REPOSITORY_ID: "20",
  HUB_GITHUB_OWNER_ID: "30",
  HUB_GITHUB_INSTALLATION_TOKEN: token,
  HUB_GITHUB_TOKEN_INSTALLATION_ID: "10",
  HUB_GITHUB_TOKEN_EXPIRES_AT: new Date(clock() + 30 * 60_000).toISOString(),
};
const baseSha = "b".repeat(40);
const headSha = "a".repeat(40);
const repo = {id: 20, name: "repo", owner: {id: 30, login: "owner"}};
const pull = {id: 40, number: 7, state: "open", title: "Review files", changed_files: 1,
  base: {repo, ref: "main", sha: baseSha}, head: {repo, ref: "topic", sha: headSha}};
const repoPath = "/repositories/20";
const pullPath = repoPath + "/pulls/7";
const filesPath = pullPath + "/files?per_page=30&page=1";
const endpoint = `/api/github-review-files?pr=7&baseSha=${baseSha}&headSha=${headSha}&installationId=10&repositoryId=20&ownerId=30&pullId=40`;

async function fixture(t, {pulls = [pull, pull], files, repos = [repo, repo], enabled = true, reviewRepo} = {}) {
  const paths = [];
  let pullReads = 0;
  let repoReads = 0;
  const server = createOverviewServer({clock, reviewRepo, env: enabled ? env : {}, async fetchImpl(url, options) {
    const target = url.pathname + url.search;
    paths.push(target);
    assert.equal(url.origin, "https://api.github.com");
    assert.equal(options.method, "GET");
    assert.equal(options.redirect, "error");
    assert.equal(options.headers.Authorization, `Bearer ${token}`);
    if (target === "/installation/repositories?per_page=2") {
      return Response.json({total_count: 1, repositories: [repo]});
    }
    if (target === repoPath) return Response.json(repos[repoReads++]);
    if (target === pullPath) return Response.json(pulls[pullReads++]);
    if (target === filesPath) return files?.() ?? Response.json([{filename: "a.txt", patch: "+line"}]);
    if (target === `${repoPath}/commits/${headSha}/check-suites?per_page=1`) {
      return Response.json({total_count: 0, check_suites: []});
    }
    if (target === `${repoPath}/commits/${headSha}/check-runs?per_page=100&filter=all&page=1`) {
      return Response.json({total_count: 0, check_runs: []});
    }
    if (target === `${repoPath}/commits/${headSha}/statuses?per_page=100&page=1`) return Response.json([]);
    assert.fail(`Unexpected provider path ${target}`);
  }});
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve())));
  const port = server.address().port;
  const read = (path = endpoint, headers = {}, method = "GET") => new Promise((resolve, reject) => {
    const req = request({hostname: "127.0.0.1", port, path, method,
      headers: {"X-Hub-Review": "1", ...headers}}, res => {
      let text = "";
      res.setEncoding("utf8");
      res.on("data", chunk => { text += chunk; });
      res.on("error", reject);
      res.on("end", () => resolve({status: res.statusCode, headers: res.headers, text}));
    });
    req.on("error", reject);
    req.end();
  });
  return {paths, read, origin: `http://127.0.0.1:${port}`};
}

test("live metadata supplies the file lookup identities even with empty checks", async t => {
  const {read, paths} = await fixture(t);
  const response = await read("/api/github-review?pr=7");
  assert.equal(response.status, 200);
  const {status, installationId, repositoryId, ownerId, pullId, checks} = JSON.parse(response.text);
  assert.deepEqual({status, installationId, repositoryId, ownerId, pullId, checks},
    {status: "no-checks", installationId: 10, repositoryId: 20, ownerId: 30, pullId: 40, checks: []});
  assert.ok(!paths.includes(filesPath));
});

test("files endpoint inherits the live review guards and rejects ambiguous queries", async t => {
  const {read, paths, origin} = await fixture(t);
  for (const [target, headers, method, status] of [
    [endpoint, {Host: "other.example"}, "GET", 400],
    [endpoint, {}, "HEAD", 405],
    [endpoint, {}, "POST", 405],
    [endpoint, {Origin: "https://other.example"}, "GET", 403],
    [endpoint, {"Sec-Fetch-Site": "same-site"}, "GET", 403],
    [endpoint, {"X-Hub-Review": ""}, "GET", 403],
    ["/api/github-review-files?pr=7", {}, "GET", 400],
    [endpoint + "&pr=7", {}, "GET", 400],
    [endpoint + "&url=https://example.test", {}, "GET", 400],
    [endpoint.replace("pr=7", "pr=%37"), {}, "GET", 400],
    [endpoint.replace("pullId=40", "pullId=040"), {}, "GET", 400],
    [endpoint.replace(baseSha, baseSha.toUpperCase()), {}, "GET", 400],
  ]) {
    const response = await read(target, headers, method);
    assert.equal(response.status, status, target);
    assert.equal(response.headers["cache-control"], "no-store");
    assert.equal(response.headers["access-control-allow-origin"], undefined);
    if (status === 405) assert.equal(response.headers.allow, "GET");
  }
  assert.deepEqual(paths, []);
  const response = await read(endpoint, {Origin: origin, "Sec-Fetch-Site": "same-origin"});
  assert.equal(response.status, 200);
  assert.equal(response.headers["cache-control"], "no-store");
  assert.equal(response.headers["access-control-allow-origin"], undefined);
  const data = JSON.parse(response.text);
  assert.equal(data.partial, false);
  assert.deepEqual(data.files, [{filename: "a.txt", patchStatus: "preview", patch: "+line"}]);
  assert.deepEqual(paths, ["/installation/repositories?per_page=2", repoPath, pullPath, filesPath,
    "/installation/repositories?per_page=2", repoPath, pullPath]);
});

test("files endpoint is disabled without the live opt-in", async t => {
  const {read, paths} = await fixture(t, {enabled: false});
  assert.equal((await read()).status, 404);
  assert.deepEqual(paths, []);
});

for (const [name, options, phase, target] of [
  ["different installation", {}, "before", endpoint.replace("installationId=10", "installationId=11")],
  ["different repository", {}, "before", endpoint.replace("repositoryId=20", "repositoryId=21")],
  ["different owner", {}, "before", endpoint.replace("ownerId=30", "ownerId=31")],
  ["different pull ID", {pulls: [{...pull, id: 41}]}, "before"],
  ["different base", {pulls: [{...pull, base: {...pull.base, sha: headSha}}]}, "before"],
  ["fork head", {pulls: [{...pull, head: {...pull.head, repo: {...repo, id: 21}}}]}, "before"],
  ["head moved during fetch", {pulls: [pull, {...pull, head: {...pull.head, sha: baseSha}}]}, "after"],
  ["pull replaced during fetch", {pulls: [pull, {...pull, id: 41}]}, "after"],
  ["changed file count moved during fetch", {pulls: [pull, {...pull, changed_files: 2}]}, "after"],
  ["repository transferred during fetch", {repos: [repo, {...repo, owner: {...repo.owner, id: 31}}]}, "after"],
]) {
  test(`files bounds reject ${name} without returning file data`, async t => {
    const {read, paths} = await fixture(t, options);
    const response = await read(target);
    assert.equal(response.status, 409);
    assert.deepEqual(JSON.parse(response.text), {status: "bounds-mismatch", phase});
    assert.equal(paths.includes(filesPath), phase === "after");
  });
}

test("file previews redact the credential, cap UTF-8 bytes and report partial coverage without following Link", async t => {
  const sample = {...pull, changed_files: 31};
  const rows = [{filename: "missing"}, {filename: "<img src=x>", patch: "+<script>text</script>"},
    {filename: token, patch: "+" + token}, {filename: "unicode", patch: "a".repeat(8190) + "😀"},
    ...Array.from({length: 26}, (_, i) => ({filename: `file-${i}`, patch: "z".repeat(8192)}))];
  const {read, paths} = await fixture(t, {pulls: [sample, sample], files: () => Response.json(rows,
    {headers: {link: "<https://example.test/ignore>; rel=\"next\""}})});
  const response = await read();
  assert.equal(response.status, 200);
  const {files, partial, changedFiles} = JSON.parse(response.text);
  assert.equal(partial, true);
  assert.equal(changedFiles, 31);
  assert.equal(files.length, 30);
  assert.deepEqual(files[0], {filename: "missing", patchStatus: "missing"});
  assert.deepEqual(files[1], {filename: "<img src=x>", patchStatus: "preview", patch: "+<script>text</script>"});
  assert.deepEqual(files[2], {filename: "[redacted]", patchStatus: "redacted"});
  assert.equal(files[3].patchStatus, "truncated");
  assert.equal(files[3].patch, "a".repeat(8190));
  assert.equal(files.at(-1).patchStatus, "truncated");
  assert.equal(files.at(-1).patch, "");
  const sizes = files.map(file => Buffer.byteLength(file.patch ?? ""));
  assert.ok(sizes.every(size => size <= 8192));
  assert.equal(sizes.reduce((total, size) => total + size, 0), 65536);
  assert.ok(!response.text.includes(token));
  assert.deepEqual(paths.filter(path => path.includes("/files")), [filesPath]);
});

test("either an incomplete count or a Link header prevents a complete-list claim", async t => {
  for (const [changedFiles, headers] of [[2, {}], [1, {link: "<https://example.test/ignore>; rel=\"next\""}]]) {
    const sample = {...pull, changed_files: changedFiles};
    const {read} = await fixture(t, {pulls: [sample, sample], files: () => Response.json([{filename: "a.txt"}], {headers})});
    const response = await read();
    assert.equal(response.status, 200);
    assert.equal(JSON.parse(response.text).partial, true);
  }
});

test("oversized provider file bodies are cancelled while streaming", async t => {
  let reads = 0;
  let cancelled = false;
  const {read} = await fixture(t, {files: () => new Response(new ReadableStream({
    pull(controller) {
      reads++;
      if (reads === 5) controller.close();
      else controller.enqueue(new Uint8Array(512 * 1024));
    },
    cancel() { cancelled = true; },
  }, {highWaterMark: 0}))});
  const response = await read();
  assert.equal(response.status, 503);
  assert.deepEqual(JSON.parse(response.text), {status: "unavailable"});
  assert.equal(reads, 3);
  assert.equal(cancelled, true);
});

test("a configured repository mismatch denies both metadata and files before a PR lookup", async t => {
  const {read, paths} = await fixture(t, {reviewRepo: "different/repo"});
  assert.ok((await read("/api/github-review?pr=7")).status >= 400);
  assert.ok((await read()).status >= 400);
  assert.ok(paths.includes(repoPath));
  assert.ok(!paths.includes(pullPath));
  assert.ok(!paths.includes(filesPath));
});
