import assert from "node:assert/strict";
import {once} from "node:events";
import {mkdtemp, rm} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {pathToFileURL} from "node:url";
import test from "node:test";
import {createServer} from "../apps/local-hub/server.mjs";
import {localProjectId, writeData} from "../apps/local-hub/storage/store.mjs";

const {HUB_QA_EDGE, HUB_QA_PLAYWRIGHT} = process.env;
test("正式タスクの詳細を ID と所属プロジェクトで照合する", {
  skip: !(HUB_QA_EDGE && HUB_QA_PLAYWRIGHT), timeout: 30_000,
}, async t => {
  const {chromium} = await import(pathToFileURL(HUB_QA_PLAYWRIGHT));
  const dir = await mkdtemp(join(tmpdir(), "hub-research-detail-"));
  t.after(() => rm(dir, {recursive:true, force:true}));
  const path = join(dir, "tasks.json");
  const at = new Date().toISOString();
  const task = (id, project, nextAction) => ({
    id, project, title:"研究結果を確認する", nextAction, status:"未確認",
    owner:"fixture-owner", updatedAt:at, deadline:null, verifiedAt:null,
    sourceUrl:null, progressThread:null, progressRef:null,
    notes:"fixture-unprojected-notes", completionNote:"fixture-unprojected-completion",
  });
  const a = task("research-a", "組織A / 研究", "A の結果を照合する");
  const b = task("research-b", "組織B / 研究", "B の結果を照合する");
  const projectA = localProjectId(a.project);
  const projectB = localProjectId(b.project);
  const removedProject = localProjectId("旧組織 / 研究");
  await writeData(path, {schemaVersion:1, revision:1, seededAt:at, updatedAt:at,
    sourceNote:"", sourceThread:null, tasks:[a, b], history:[]});
  const hub = createServer(path);
  hub.listen(0, "127.0.0.1");
  await once(hub, "listening");
  t.after(() => new Promise(resolve => hub.close(resolve)));
  const origin = "http://127.0.0.1:" + hub.address().port;
  const browser = await chromium.launch({executablePath:HUB_QA_EDGE, headless:true,
    args:["--disable-background-networking", "--disable-component-update", "--disable-sync"]});
  t.after(() => browser.close());
  const context = await browser.newContext({serviceWorkers:"block"});
  await context.route("**/*", route => new URL(route.request().url()).origin === origin
    ? route.continue() : route.abort());
  const page = await context.newPage();
  page.setDefaultTimeout(4_000);
  const detailReads = [];
  page.on("request", req => {
    const url = new URL(req.url());
    if (url.pathname === "/api/tasks" && !url.searchParams.has("historyProject")) {
      detailReads.push(url.searchParams.get("id"));
    }
  });
  const detail = page.locator("#task-detail");
  const notice = page.locator("#task-route-notice");
  function open(taskId, project, modern = true) {
    const query = new URLSearchParams({view:"overview", mode:"task", task:taskId, project});
    if (modern) query.set("f", "1");
    return page.goto(origin + "/project/index.html?" + query);
  }

  await t.test("タスク初回表示の読み込み中に Tab で選んだ位置から移動を続ける", async () => {
    const gate = Promise.withResolvers();
    await page.route(origin + "/project/ui-source.json", route => gate.resolve(route), {times:1});
    await open(a.id, "hub:" + projectA);
    const request = await gate.promise;
    const focus = () => page.evaluate(() => document.activeElement.id);
    await page.keyboard.press("Tab");
    await page.keyboard.press("Tab");
    assert.equal(await focus(), "hub-logo");
    await request.continue();
    await detail.getByText(a.nextAction, {exact:true}).waitFor();
    const after = await focus();
    await page.keyboard.press("Tab");
    assert.deepEqual([after, await focus()], ["hub-logo", "filter-toggle"]);
    await page.keyboard.press("Tab");
    assert.equal(await focus(), "settings-toggle");
    let reachedTask = false;
    for (let i = 0; i < 30; i++) {
      await page.keyboard.press("Tab");
      const id = await focus();
      assert.equal(await page.locator("dialog[open], dialog :focus, [hidden] :focus, [hidden]:focus").count(), 0);
      if (id === "full-path") reachedTask = true;
      if (id === "hub-logo") break;
    }
    assert.ok(reachedTask);
    assert.equal(await focus(), "hub-logo");
  });

  await t.test("所属が一致する深いリンクから同名タスクを ID で開く", async () => {
    detailReads.length = 0;
    const source = await fetch(origin + "/project/ui-source.json");
    assert.equal(source.headers.get("X-Hub-Task-Detail"), "available");
    assert.deepEqual(await source.json(), {version:1, source:"local", catalog:{
      projects:[[a, projectA], [b, projectB]].map(([row, id]) => ({id, name:row.project, origin:{kind:"hub"}})),
      tasks:[[a, projectA], [b, projectB]].map(([row, projectId]) => ({
        id:row.id, title:row.title, projectId, hubTaskId:row.id, ledgerStatus:row.status,
      })),
    }});
    for (const [row, projectId] of [[a, projectA], [b, projectB]]) {
      await open(row.id, "hub:" + projectId);
      await detail.waitFor();
      assert.equal(await page.evaluate(() => document.activeElement.id), "page-name");
      assert.equal(await page.locator("#task-code").textContent(), row.id);
      assert.equal(await page.locator("#task-context").textContent(), row.project);
      await detail.getByText(row.nextAction, {exact:true}).waitFor();
      assert.equal(await notice.isVisible(), false);
      assert.doesNotMatch(await detail.textContent(), /fixture-owner|fixture-unprojected/);
      assert.equal(await detail.getByText(row === a ? b.nextAction : a.nextAction, {exact:true}).count(), 0);
    }
    assert.deepEqual(detailReads, [a.id, b.id]);
  });

  await t.test("フィルタ範囲外と未登録の ID は同じ対象不明表示になる", async () => {
    detailReads.length = 0;
    for (const id of [a.id, "research-missing"]) {
      await open(id, "hub:" + projectB);
      await notice.waitFor();
      assert.equal(await detail.isVisible(), false);
    }
    assert.deepEqual(detailReads, []);
  });

  await t.test("旧リンクで所属プロジェクトが消えても詳細を取得しない", async () => {
    detailReads.length = 0;
    await open(a.id, removedProject, false);
    await page.waitForFunction(() => document.getElementById("source-status").hidden);
    assert.equal(await detail.isVisible(), false);
    assert.equal(await notice.isVisible(), true);
    assert.equal(new URL(page.url()).searchParams.get("project"), removedProject);
    await page.reload();
    await notice.waitFor();
    assert.equal(await detail.isVisible(), false);
    assert.deepEqual(detailReads, []);
  });
});
