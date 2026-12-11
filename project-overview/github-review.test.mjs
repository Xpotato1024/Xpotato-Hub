import assert from "node:assert/strict";
import {setImmediate} from "node:timers/promises";
import test from "node:test";
import {openReviewPage} from "./review.mjs";

function documentFixture({intake = false} = {}) {
  const node = tagName => ({tagName, hidden: true, textContent: "", children: [],
    set innerHTML(value) { assert.fail(`Unexpected HTML sink: ${value}`); },
    append(...children) { this.children.push(...children); },
    replaceChildren(...children) { this.children = children; }});
  const nodes = new Map(["github-review", "github-review-title", "github-review-repository",
    "github-review-link", "github-review-base", "github-review-head", "github-review-time",
    "github-review-details", "github-review-status", "github-review-checks", "github-review-files-controls",
    "github-review-files-button", "github-review-files-status", "github-review-files-list"].map(id => [id, node()]));
  if (intake) {
    for (const suffix of ["", "-form", "-text", "-status", "-fallback", "-refresh", "-direct", "-original"]) {
      nodes.set("github-review-intake" + suffix, node());
    }
    const save = node("button");
    nodes.get("github-review-intake-form").querySelector = () => save;
    nodes.get("github-review").prepend = child => nodes.get("github-review").children.unshift(child);
  }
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
    assert.equal(options.headers["X-Hub-Review-Detail"], "failed-job");
    assert.equal(options.mode, "same-origin");
    assert.equal(options.credentials, "omit");
    return Response.json(snapshot);
  });
  assert.equal(doc.getElementById("review-lab"), undefined);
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

test("only a current standalone review displays the verified failed-job link", async () => {
  const doc = documentFixture({intake: true});
  const observedAt = Date.now() - 1_000;
  const failedJob = {runId: "123456", jobId: "789012"};
  const current = {...snapshot, ciTarget: "pr-head", observedAt, expiresAt: observedAt + 60_000, failedJob};
  const search = "?source=github&pr=7";
  const links = () => doc.getElementById("github-review-checks").children
    .flatMap(row => row.children).filter(node => node.tagName === "a");
  const render = data => openReviewPage(doc, search, () => Response.json(data));
  await render(current);
  assert.equal(links().length, 1);
  assert.equal(links()[0].href, "https://github.com/example-owner/example-repo/actions/runs/123456/job/789012");
  assert.equal(links()[0].rel, "noreferrer");
  assert.equal(links()[0].textContent, "GitHub で失敗したジョブを開く");

  for (const overrides of [
    {number: 8}, {expiresAt: observedAt}, {observedAt: current.expiresAt}, {ciTarget: "test-merge"},
    {headSha: "short"}, {repository: "outside.invalid/a/b"}, {failedJob: undefined},
    {failedJob: {...failedJob, runId: 123456}}, {failedJob: {...failedJob, jobId: "789012\n"}},
    {failedJob: {...failedJob, jobId: "789012?redirect=1"}}, {checks: [{name: "ci", status: "success"}]},
  ]) {
    await render({...current, ...overrides});
    assert.deepEqual(links(), [], JSON.stringify(overrides));
  }

  await openReviewPage(doc, search + "&task=task-7", (url, {headers}) => {
    assert.equal(url, "./api/github-review?pr=7");
    assert.deepEqual(headers, {"X-Hub-Review": "1"});
    return Response.json(current);
  }, "/local-review/review.html");
  assert.deepEqual(links(), []);

  let finish;
  const pending = openReviewPage(doc, search, () => new Promise(resolve => { finish = resolve; }));
  await openReviewPage(doc, "?source=github&pr=8", () => Response.json({...current, number: 8, failedJob: undefined}));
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

test("invalid and unavailable live reviews show no demo and empty evidence has its own state", async () => {
  const render = async (search, fetchImpl) => {
    const doc = documentFixture();
    await openReviewPage(doc, search, fetchImpl);
    assert.equal(doc.getElementById("review-lab"), undefined);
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

test("demo and unspecified sources show unavailable without fetching or falling back", async () => {
  for (const search of ["", "?source=demo", "?source=demo&pr=7"]) {
    const doc = documentFixture();
    let reads = 0;
    await openReviewPage(doc, search, async () => { reads++; });
    assert.equal(reads, 0);
    assert.equal(doc.getElementById("review-lab"), undefined);
    assert.equal(doc.getElementById("github-review").hidden, false);
    assert.match(doc.getElementById("github-review-status").textContent, /URL/);
    assert.equal(doc.getElementById("github-review-link").hidden, true);
    assert.deepEqual(doc.getElementById("github-review-checks").children, []);
  }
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
  await openReviewPage(doc, "?source=github&pr=7", async (url, options) => {
    reads.push(url);
    assert.equal(options.headers["X-Hub-Review"], "1");
    assert.equal(options.mode, "same-origin");
    assert.equal(options.credentials, "omit");
    assert.equal(options.cache, "no-store");
    assert.equal(options.redirect, "error");
    if (reads.length === 1) return Response.json(fileSnapshot);
    assert.deepEqual(options.headers, {"X-Hub-Review": "1"});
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

test("stale file requests cannot overwrite the new selection", async () => {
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
  assert.equal(doc.getElementById("review-lab"), undefined);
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
  assert.equal(doc.getElementById("review-lab"), undefined);
});

test("a stale intake reply cannot enable buttons while a newer selection is pending", async () => {
  const doc = documentFixture({intake: true});
  const element = name => doc.getElementById("github-review-intake-" + name);
  const buttons = [element("form").querySelector("button"), element("direct"), element("refresh")];
  const observation = {...fileSnapshot, pullState: "open"};
  const pending = new Map();
  const open = (taskId, headSha) => openReviewPage(doc, "?source=github&pr=7&task=" + taskId, (url, options) => {
    if (url !== "./api/intake") return Response.json({...observation, headSha});
    assert.equal(JSON.parse(options.body).taskId, taskId);
    return new Promise(resolve => pending.set(taskId, resolve));
  }, "/local-review/review.html");
  const reply = (taskId, headSha, original) => Response.json({state: "awaiting_intake", original,
    scope: {taskId, scopeId: "1".repeat(64), repository: observation.repository, number: 7,
      prId: "40", repositoryId: "20", ownerId: "30", installationId: "10",
      baseSha: observation.baseSha, headSha}});
  const a = open("fixture-a", "a".repeat(40));
  await setImmediate();
  const b = open("fixture-b", "c".repeat(40));
  await setImmediate();
  assert.equal(pending.size, 2);
  assert.ok(buttons.every(button => button.disabled));
  pending.get("fixture-a")(reply("fixture-a", "a".repeat(40), "A の理由"));
  await a;
  assert.ok(buttons.every(button => button.disabled));
  assert.equal(element("original").textContent, "");
  pending.get("fixture-b")(reply("fixture-b", "c".repeat(40), "B の理由"));
  await b;
  assert.ok(buttons.every(button => !button.disabled));
  assert.equal(element("original").textContent, "B の理由");
  assert.equal(doc.getElementById("github-review-head").title, "c".repeat(40));
});

test("local return reasons are cleared when refresh cannot confirm the selected task and revision", async () => {
  const doc = documentFixture({intake: true});
  const element = name => doc.getElementById("github-review-intake-" + name);
  const observation = {...fileSnapshot, pullState: "open"};
  const scope = {taskId: "fixture-current", scopeId: "1".repeat(64),
    repository: observation.repository, number: observation.number, prId: "40",
    repositoryId: "20", ownerId: "30", installationId: "10",
    baseSha: observation.baseSha, headSha: observation.headSha};
  let response;
  const view = (target, reason) => Response.json({scope: target, state: "awaiting_intake", original: reason});
  const open = taskId => openReviewPage(doc, "?source=github&pr=7&task=" + taskId, (url, options) => {
    if (url === "./api/github-review?pr=7") return Response.json(observation);
    assert.equal(url, "./api/intake");
    assert.deepEqual(JSON.parse(options.body), {operation: "inspect", taskId,
      baseSha: scope.baseSha, headSha: scope.headSha});
    return response;
  }, "/local-review/review.html");

  response = view(scope, "旧表示");
  await open(scope.taskId);
  assert.equal(element("original").textContent, "旧表示");

  for (const mismatch of [
    () => view({...scope, taskId: "fixture-other"}, "別タスク"),
    () => view({...scope, headSha: "c".repeat(40)}, "旧版"),
    () => view({...scope, baseSha: "d".repeat(40)}, "旧ベース"),
    () => Response.json({error: "stale-review"}, {status: 409}),
  ]) {
    response = mismatch();
    element("refresh").onclick();
    await setImmediate();
    assert.match(element("status").textContent, /対象版が変わりました/);
    assert.equal(element("original").hidden, true);
    assert.equal(element("original").textContent, "");
    assert.equal(element("form").hidden, true);
    assert.equal(element("fallback").hidden, true);

    response = view(scope, "最新理由");
    element("refresh").onclick();
    await setImmediate();
    assert.equal(element("original").hidden, false);
    assert.equal(element("original").textContent, "最新理由");
    const [link] = doc.getElementById("github-review").children;
    assert.match(link.href, /fixture-current/);
  }

  response = Response.json({error: "intake-unavailable"}, {status: 503});
  await open("fixture-other");
  assert.equal(element("original").hidden, true);
  assert.equal(element("original").textContent, "");
  assert.match(doc.getElementById("github-review").children[0].href, /fixture-other/);
});

test("operator dispatch states and outcomes never imply business completion", async () => {
  const doc = documentFixture({intake: true});
  const observation = {...fileSnapshot, pullState: "open"};
  const scope = {taskId: "fixture-current", scopeId: "1".repeat(64),
    repository: observation.repository, number: observation.number, prId: "40",
    repositoryId: "20", ownerId: "30", installationId: "10",
    baseSha: observation.baseSha, headSha: observation.headSha};
  const cases = [
    [{status: "dispatch-pending"}, "Runner の受付確認待ち"],
    [{status: "dispatched"}, "Runner 受付済み · 結果待ち"],
    [{status: "dispatch-terminal", dispatch: {outcome: "verified"}}, "試行終了 · 検証済み"],
    [{status: "dispatch-terminal", dispatch: {outcome: "verification-failed"}}, "試行終了 · 検証に失敗"],
    [{status: "dispatch-terminal", dispatch: {outcome: "expired-unstarted"}}, "試行終了 · 未開始で期限切れ"],
    [{status: "dispatch-terminal", dispatch: {outcome: "expired-unissued"}}, "試行終了 · 未送出で期限切れ"],
    [{status: "dispatch-terminal", dispatch: {outcome: "reconciled"}}, "試行終了 · 状態を照合済み"],
    [{status: "dispatch-terminal"}, "試行終了 · 記録を確認"],
    [{status: "dispatch-terminal", dispatch: {outcome: "unknown"}}, "試行終了 · 記録を確認"],
    [{status: "dispatch-terminal", dispatch: {outcome: "__proto__"}}, "試行終了 · 記録を確認"],
    [{status: "running"}, "ローカル修正を確認中"],
    [{status: "pending-verification"}, "ローカル修正済み · 運用者による完了の再確認待ち"],
  ];
  for (const [attempt, expected] of cases) {
    await openReviewPage(doc, "?source=github&pr=7&task=" + scope.taskId, url =>
      Response.json(url === "./api/github-review?pr=7" ? observation : {
        scope, state: "acknowledged", original: null,
        attempt: {profile: "operator-text-correction-v1", ...attempt},
      }), "/local-review/review.html");
    assert.equal(doc.getElementById("github-review-intake-status").textContent, expected,
      JSON.stringify(attempt));
  }
});
