import assert from "node:assert/strict";
import test from "node:test";
import {openReviewPage} from "./review.mjs";

function documentFixture() {
  const node = () => ({hidden: true, textContent: "", children: [],
    replaceChildren(...children) { this.children = children; }});
  const nodes = new Map(["review-lab", "github-review", "github-review-title", "github-review-repository",
    "github-review-link", "github-review-base", "github-review-head", "github-review-time",
    "github-review-details", "github-review-status", "github-review-checks"].map(id => [id, node()]));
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
