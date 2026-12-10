import assert from "node:assert/strict";
import test from "node:test";
import {openReviewPage} from "./review.mjs";

function documentFixture() {
  const node = tagName => ({tagName, hidden: true, textContent: "", children: [],
    set innerHTML(value) { assert.fail(`Unexpected HTML sink: ${value}`); },
    replaceChildren(...children) { this.children = children; },
    prepend(...children) { this.children.unshift(...children); },
    append(...children) { this.children.push(...children); }});
  const nodes = new Map(["review-lab", "github-review", "github-review-title", "github-review-repository",
    "github-review-link", "github-review-base", "github-review-head", "github-review-time",
    "github-review-details", "github-review-status", "github-review-checks", "github-review-files-controls",
    "github-review-files-button", "github-review-files-status", "github-review-files-list"].map(id => [id, node()]));
  nodes.get("review-lab").hidden = false;
  return {getElementById: id => nodes.get(id), createElement: node, title: ""};
}

const snapshot = {status: "observed", number: 7, title: "<img src=x> 確認用の変更",
  repository: "example-owner/example-repo", baseRef: "main", baseSha: "b".repeat(40),
  headRef: "topic", headSha: "a".repeat(40), observedAt: Date.UTC(2026, 0, 1),
  checks: ["success", "pending", "failure", "skipped"].map(status => ({name: "<b>check</b>", status}))};

test("the explicit GitHub review loads only the live evidence through the same origin", async () => {
  const doc = documentFixture();
  let reads = 0;
  const pending = openReviewPage(doc, "?source=github&pr=7", async (url, options) => {
    reads++;
    assert.equal(url, "./api/github-review?pr=7");
    assert.equal(options.headers["X-Hub-Review"], "1");
    assert.equal(options.mode, "same-origin");
    assert.equal(options.credentials, "omit");
    return Response.json(snapshot);
  });
  assert.equal(doc.getElementById("review-lab").hidden, true);
  assert.equal(doc.getElementById("github-review").hidden, false);
  await pending;
  assert.equal(reads, 1);
  assert.equal(doc.getElementById("github-review-title").textContent, "PR #7 <img src=x> 確認用の変更");
  assert.equal(doc.getElementById("github-review-repository").textContent, snapshot.repository);
  assert.equal(doc.getElementById("github-review-link").href, "https://github.com/example-owner/example-repo/pull/7");
  assert.equal(doc.getElementById("github-review-base").textContent, "main (bbbbbbbb)");
  assert.equal(doc.getElementById("github-review-base").title, snapshot.baseSha);
  assert.equal(doc.getElementById("github-review-head").textContent, "topic (aaaaaaaa)");
  assert.equal(doc.getElementById("github-review-head").title, snapshot.headSha);
  assert.match(doc.getElementById("github-review-time").textContent, /2026/);
  assert.deepEqual(doc.getElementById("github-review-checks").children.map(row => row.textContent),
    ["成功", "待機中・実行中", "失敗", "スキップ"].map(label => `<b>check</b> · ${label}`));
});

test("manual and task-backed browser reviews use the same URL with different detail headers", async () => {
  const reads = [];
  const fetchImpl = (url, {headers}) => {
    reads.push({url, headers});
    return Response.json(snapshot);
  };
  await openReviewPage(documentFixture(), "?source=github&pr=7", fetchImpl, "/review.html");
  await openReviewPage(documentFixture(), "?source=github&pr=7&task=task-7", fetchImpl, "/local-review/review.html");
  assert.deepEqual(reads, [
    {url: "./api/github-review?pr=7", headers: {"X-Hub-Review": "1", "X-Hub-Review-Detail": "failed-job"}},
    {url: "./api/github-review?pr=7", headers: {"X-Hub-Review": "1"}},
  ]);
});

test("failed-job links require fresh PR-head evidence and display-safe identifiers", async () => {
  const doc = documentFixture();
  const checks = doc.getElementById("github-review-checks");
  const observedAt = Date.now() - 1_000;
  const current = {...snapshot, ciTarget: "pr-head", observedAt, expiresAt: observedAt + 60_000,
    checks: [{name: "check", status: "failure"}],
    failedJob: {runId: "123456", jobId: "789012"}};
  const render = data => openReviewPage(doc, "?source=github&pr=7", () => Response.json(data));
  const links = () => checks.children.flatMap(row => row.children).filter(node => node.tagName === "a");

  await render(current);
  const [link] = links();
  assert.equal(links().length, 1);
  assert.equal(link.href, "https://github.com/example-owner/example-repo/actions/runs/123456/job/789012");
  assert.equal(link.rel, "noreferrer");

  for (const [label, overrides] of [
    ["expired receipt", {expiresAt: observedAt}],
    ["future observation", {observedAt: current.expiresAt}],
    ["test-merge target", {ciTarget: "test-merge"}],
    ["unverified target", {ciTarget: undefined}],
    ["malformed head", {headSha: "aaaaaaaa"}],
    ["invalid repository slug", {repository: "../invalid"}],
    ["missing failed job", {failedJob: undefined}],
    ["numeric run ID", {failedJob: {...current.failedJob, runId: 123456}}],
    ["malformed job ID", {failedJob: {...current.failedJob, jobId: "789012?other=1"}}],
    ["different PR", {number: 8}],
  ]) {
    await render({...current, ...overrides});
    assert.deepEqual(links(), [], label);
  }

  let finish;
  const pending = openReviewPage(doc, "?source=github&pr=7", () =>
    new Promise(resolve => { finish = resolve; }));
  await openReviewPage(doc, "?source=github&pr=8", () =>
    Response.json({...current, number: 8, headSha: "c".repeat(40), failedJob: undefined}));
  finish(Response.json(current));
  await pending;
  assert.match(doc.getElementById("github-review-title").textContent, /^PR #8 /);
  assert.deepEqual(links(), []);
});

test("only fresh explicit PR-head failures with unique check names are repair candidates", async () => {
  const doc = documentFixture();
  const status = doc.getElementById("github-review-status");
  const observedAt = Date.now() - 1_000;
  const failure = {name: "check", status: "failure"};
  const current = {...snapshot, ciTarget: "pr-head", observedAt, expiresAt: observedAt + 60_000,
    checks: [failure]};
  const render = async data => {
    await openReviewPage(doc, "?source=github&pr=7", () => Response.json(data));
    return status.textContent;
  };

  assert.match(await render(current), /CI 失敗 · 修正候補/);
  assert.doesNotMatch(await render({...current,
    checks: [{name: "check", status: "success"}]}), /修正候補/);
  for (const status of ["success", "pending"]) {
    assert.doesNotMatch(await render({...current,
      checks: [failure, {name: "CHECK", status}]}), /修正候補/);
  }

  for (const data of [
    {...current, expiresAt: observedAt},
    {...current, observedAt: current.expiresAt},
    {...current, ciTarget: undefined},
    {...current, ciTarget: "test-merge"},
    {...current, checks: ["skipped", "timed_out", "error"].map(status => ({name: "check", status}))},
  ]) {
    assert.doesNotMatch(await render(data), /修正候補/);
  }
  assert.deepEqual(doc.getElementById("github-review-checks").children.map(row => row.textContent),
    ["check · スキップ", "check · タイムアウト", "check · エラー"]);
});

test("invalid and unavailable live reviews keep the demo hidden and empty evidence has its own state", async () => {
  const render = async (search, fetchImpl) => {
    const doc = documentFixture();
    await openReviewPage(doc, search, fetchImpl);
    assert.equal(doc.getElementById("review-lab").hidden, true);
    assert.equal(doc.getElementById("github-review-link").hidden, true);
    assert.equal(doc.getElementById("github-review-checks").children.length, 0);
    return doc.getElementById("github-review-status").textContent;
  };
  const search = "?source=github&pr=7";
  let reads = 0;
  for (const invalid of ["?source=github", "?source=github&pr=0", "?source=github&pr=7&pr=8",
    "?source=github&source=demo&pr=7", "?source=github&pr=7&repo=other", "?source=other&pr=7"]) {
    assert.match(await render(invalid, async () => { reads++; }), /URL/);
  }
  assert.equal(reads, 0);
  assert.match(await render(search, async () => { throw new Error("private details"); }), /取得できません/);
  assert.match(await render(search, async () => Response.json({status: "unavailable"}, {status: 503})), /取得できません/);
  assert.match(await render(search, async () => Response.json({...snapshot, number: 8})), /取得できません/);
  assert.match(await render(search, async () => Response.json({...snapshot,
    status: "no-checks", checks: [], repository: "../invalid"})), /見つかりません/);
});

const fileSnapshot = {...snapshot, status: "no-checks", checks: [], installationId: 10,
  repositoryId: 20, ownerId: 30, pullId: 40};
const fileResponse = {...fileSnapshot, status: "observed", changedFiles: 4, partial: true, files: [
  {filename: "<img src=x onerror=alert(1)>", patchStatus: "preview", patch: "+<script>alert(1)</script>"},
  {filename: "missing", patchStatus: "missing"},
  {filename: "long", patchStatus: "truncated", patch: "+partial"},
]};
const filesElement = (doc, name) => doc.getElementById("github-review-files-" + name);

test("real file previews load only on click after empty checks and render provider strings as text", async () => {
  const doc = documentFixture();
  const reads = [];
  let finish;
  let fileHeaders;
  await openReviewPage(doc, "?source=github&pr=7", async (url, options) => {
    reads.push(url);
    assert.equal(options.headers["X-Hub-Review"], "1");
    assert.equal(options.mode, "same-origin");
    assert.equal(options.credentials, "omit");
    assert.equal(options.cache, "no-store");
    assert.equal(options.redirect, "error");
    if (reads.length === 1) return Response.json(fileSnapshot);
    fileHeaders = options.headers;
    return new Promise(resolve => { finish = resolve; });
  });
  assert.deepEqual(reads, ["./api/github-review?pr=7"]);
  assert.equal(filesElement(doc, "controls").hidden, false);
  const button = filesElement(doc, "button");
  const pending = button.onclick();
  await button.onclick();
  assert.equal(button.disabled, true);
  assert.deepEqual(reads, ["./api/github-review?pr=7",
    `./api/github-review-files?pr=7&baseSha=${snapshot.baseSha}&headSha=${snapshot.headSha}&installationId=10&repositoryId=20&ownerId=30&pullId=40`]);
  finish(Response.json(fileResponse));
  await pending;
  assert.deepEqual(fileHeaders, {"X-Hub-Review": "1"});
  const [preview, missing, truncated] = filesElement(doc, "list").children;
  assert.equal(preview.tagName, "details");
  assert.equal(preview.children[0].tagName, "summary");
  assert.equal(preview.children[0].textContent, fileResponse.files[0].filename);
  assert.equal(preview.children[1].tagName, "pre");
  assert.equal(preview.children[1].textContent, fileResponse.files[0].patch);
  assert.match(missing.children[1].textContent, /パッチがありません/);
  assert.match(truncated.children[1].textContent, /表示上限/);
  assert.match(filesElement(doc, "status").textContent, /先頭ページ/);
});

test("stale file requests cannot overwrite the new selection or activate mock review", async () => {
  const doc = documentFixture();
  const button = filesElement(doc, "button");
  let finish;
  await openReviewPage(doc, "?source=github&pr=7", url => url.includes("-files?") ?
    new Promise(resolve => { finish = resolve; }) : Response.json(fileSnapshot));
  const pending = button.onclick();
  const second = {...fileSnapshot, number: 8, pullId: 41};
  await openReviewPage(doc, "?source=github&pr=8", url => url.includes("-files?") ?
    Response.json({status: "bounds-mismatch", phase: "after"}, {status: 409}) : Response.json(second));
  await button.onclick();
  const message = filesElement(doc, "status").textContent;
  assert.match(message, /開き直/);
  finish(Response.json(fileResponse));
  await pending;
  assert.equal(filesElement(doc, "status").textContent, message);
  assert.deepEqual(filesElement(doc, "list").children, []);
  assert.equal(doc.getElementById("review-lab").hidden, true);
});

test("unavailable metadata hides the file action and out-of-bounds file data stays empty", async () => {
  const doc = documentFixture();
  await openReviewPage(doc, "?source=github&pr=7", () => Response.json({status: "unavailable"}, {status: 503}));
  assert.equal(filesElement(doc, "controls").hidden, true);
  await openReviewPage(doc, "?source=github&pr=7", url => url.includes("-files?") ?
    Response.json({...fileResponse, repositoryId: 21}) : Response.json(fileSnapshot));
  await filesElement(doc, "button").onclick();
  assert.match(filesElement(doc, "status").textContent, /取得できません/);
  assert.deepEqual(filesElement(doc, "list").children, []);
  assert.equal(doc.getElementById("review-lab").hidden, true);
});
