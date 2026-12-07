import assert from "node:assert/strict";
import {once} from "node:events";
import {createServer as createHTTPServer} from "node:http";
import {mkdtemp, readFile, unlink} from "node:fs/promises";
import {isAbsolute, join} from "node:path";
import {pathToFileURL} from "node:url";
import {createServer} from "../apps/local-hub/server.mjs";
import {writeData} from "../apps/local-hub/storage/store.mjs";
import {createOverviewRequestHandler} from "../project-overview/server.mjs";
import {seed} from "../test/fixture.mjs";

const [playwright, executablePath, tempRoot] = process.argv.slice(2);
assert.ok([playwright, executablePath, tempRoot].every(path => path && isAbsolute(path)),
  "Playwright Core の index.mjs、Edge、登録済み一時ルートを絶対パスで指定してください");
const temp = await mkdtemp(join(tempRoot, "mobile-interaction-"));
process.env.TEMP = process.env.TMP = process.env.TMPDIR = temp;
const {chromium, devices} = await import(pathToFileURL(playwright));

const projects = Array.from({length:24}, (_, i) => ({id:"fixture-" + i, name:"架空プロジェクト " + i}));
const app = createServer(join(temp, "unused-data.json"));
const fixtureRequest = createOverviewRequestHandler({env:{}});
const server = createHTTPServer((req, res) => {
  if (req.url.startsWith("/api/local/runner-management")) {
    res.writeHead(200, {"Content-Type":"application/json"});
    res.end(JSON.stringify({status:"snapshot", projects, endpoints:[]}));
  } else if (["/project/ui-source.json", "/project/adapters/ui-fixture.mjs"].includes(req.url)) {
    void fixtureRequest(req, res, req.url.slice("/project".length));
  } else app.emit("request", req, res);
});
const taskPath = join(temp, "local-tasks.json");
const local = createServer(taskPath);
const localRequest = local.listeners("request")[0];
let sourceFault;
local.removeListener("request", localRequest);
local.on("request", (req, res) => {
  if (req.url !== "/project/ui-source.json" || !sourceFault) return localRequest(req, res);
  const {kind, code, body, started} = sourceFault;
  sourceFault = undefined;
  started({closed:once(res, "close")});
  const headers = {"Content-Type":"application/json", "Cache-Control":"no-store"};
  if (kind === "body") {
    res.writeHead(200, headers);
    res.write('{"version":1,');
  } else if (kind !== "headers") {
    res.writeHead(code, headers);
    res.end(JSON.stringify(body));
  }
});
function faultOnNextRead(kind, code = 502, body = {error:"fake upstream failure"}) {
  return new Promise(started => { sourceFault = {kind, code, body, started}; });
}
const ledger = structuredClone(seed);
const task = ledger.tasks.find(item => item.status === "作業中");
task.notes = "storage-secret-sentinel";
task.sourceUrl = "https://example.invalid/private-ledger-link";
const shortLabel = {...task, id:"t1", title:"進"};
const longLabel = {...task, id:"q".repeat(80), title:"進捗見出しの折り返しを確認する架空のタスク"};
ledger.tasks.push(shortLabel, longLabel);
const errors = [];
let browser;
try {
  server.listen(0, "127.0.0.1");
  local.listen(0, "127.0.0.1");
  await Promise.all([once(server, "listening"), once(local, "listening"), writeData(taskPath, ledger)]);
  const origin = "http://127.0.0.1:" + server.address().port;
  const localOrigin = "http://127.0.0.1:" + local.address().port;
  browser = await chromium.launchPersistentContext(join(temp, "edge"), {
    ...devices["iPhone SE"], viewport:{width:320, height:568}, executablePath, headless:true,
    serviceWorkers:"block",
    args:["--disable-background-networking", "--disable-component-update", "--no-first-run",
      "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1"],
  });
  await browser.route(url => ![origin, localOrigin].includes(url.origin), route => route.abort());
  const page = browser.pages()[0];
  page.on("pageerror", error => errors.push(error.message));
  page.on("console", message => { if (message.type() === "error") errors.push(message.text()); });
  const dialog = page.locator("#project-filter");
  const fields = page.locator("#filter-fields");
  const toggle = page.locator("#filter-toggle");
  const openFilter = async () => {
    await toggle.evaluate(button => button.click());
    assert.equal(await dialog.evaluate(el => el.matches(":modal")), true);
  };

  await page.clock.install();
  await page.goto(origin + "/project/?view=progress");
  const advanceFixture = async duration => {
    // Give each real HTTP read time to finish before advancing its virtual deadline.
    for (let elapsed = 0; elapsed < duration; elapsed += 5_000) {
      const finished = page.waitForEvent("requestfinished", request => request.url() === origin + "/project/ui-source.json");
      await page.clock.runFor(5_000);
      await finished;
    }
  };
  const group = page.locator('details[data-detail-key="task-progress:HUB-024"]');
  await group.locator(":scope > summary").click();
  const beforeRuns = await group.locator(".agent-entry").count();
  const summary = group.locator('.agent-entry details > summary').last();
  await summary.click();
  const before = await summary.evaluate(el => {
    el.focus({preventScroll:true});
    window.scrollBy(0, el.getBoundingClientRect().top - 160);
    window.qaSummary = el;
    window.qaGroup = el.closest(".agent-task-group");
    return {y:scrollY, top:el.getBoundingClientRect().top, key:el.dataset.focusKey};
  });
  assert.ok(before.y > 0 && Math.abs(before.top - 160) <= 2, JSON.stringify(before));
  await advanceFixture(35_000);
  const after = await page.evaluate(key => {
    const el = document.querySelector('[data-focus-key="' + CSS.escape(key) + '"]');
    return {y:scrollY, top:el.getBoundingClientRect().top, same:el === window.qaSummary,
      focused:document.activeElement === el, open:el.parentElement.open && window.qaGroup.open,
      runs:el.closest(".agent-task-group").querySelectorAll(".agent-entry").length};
  }, before.key);
  assert.ok(after.y > 0 && Math.abs(after.top - before.top) <= 2, JSON.stringify({before, after}));
  assert.ok(after.same && after.focused && after.open, JSON.stringify(after));

  const during = await page.evaluate(() => scrollY);
  await openFilter();
  const checkbox = fields.locator('input[data-filter-field]:not([value=""])').first();
  await checkbox.check();
  await fields.evaluate(el => { el.scrollTop = 100; });
  const modalBefore = await fields.evaluate(el => ({top:el.scrollTop, y:scrollY}));
  assert.ok(modalBefore.top > 0 && modalBefore.y === during);
  await page.locator("#agent-map").evaluate(el => { window.qaMarkup = el.lastMarkup; });
  await advanceFixture(25_000);
  await page.waitForFunction(before => document.querySelector('[data-detail-key="task-progress:HUB-024"]')
    .querySelectorAll(".agent-entry").length > before, beforeRuns);
  assert.ok(await page.locator("#agent-map").evaluate(el => el.lastMarkup !== window.qaMarkup));
  assert.ok(await group.locator(".agent-entry").count() > beforeRuns, "絞り込み中も架空の実行が追加される");
  assert.deepEqual(await fields.evaluate(el => ({top:el.scrollTop, y:scrollY})), modalBefore);
  assert.ok(await checkbox.isChecked());
  assert.ok(await checkbox.evaluate(el => el === document.activeElement));
  await page.keyboard.press("Escape");
  assert.equal(await dialog.isVisible(), false);
  assert.equal(await page.evaluate(() => scrollY), during);
  await openFilter();
  assert.equal(await checkbox.isChecked(), false, "Esc は下書きを破棄する");
  await page.keyboard.press("Escape");
  const progressScroll = await page.evaluate(() => scrollY);
  assert.ok(progressScroll > 0);
  await group.locator("..").locator(".agent-task-focus").evaluate(link => link.click());
  assert.equal(await page.evaluate(() => scrollY), 0, "明示的な遷移は先頭を表示する");
  await page.goBack();
  assert.ok(Math.abs(await page.evaluate(() => scrollY) - progressScroll) <= 2, "履歴から一覧に戻ると閲覧位置が復元される");
  assert.ok(await group.evaluate(el => el.open));
  await openFilter();
  await checkbox.focus();
  await page.keyboard.press("Space");
  await page.keyboard.press("Enter");
  assert.equal(await dialog.isVisible(), false);
  assert.ok(new URL(page.url()).searchParams.has("f"), "チェックボックス上の Enter で条件を適用する");
  await openFilter();
  await page.goBack();
  assert.equal(await dialog.isVisible(), false, "履歴遷移は開いていた絞り込みを閉じる");

  const reordered = await page.evaluate(async () => {
    const {updatePanel} = await import("/project/ui/panel.mjs");
    const panel = document.createElement("section");
    document.body.append(panel);
    const row = (id, label) => '<details data-detail-key="' + id +
      '"><summary data-focus-key="' + id + '">' + label + '</summary></details>';
    updatePanel(panel, row("a", "最初") + row("b", "更新前") + row("c", "最後"));
    const retained = panel.children[1];
    const control = retained.firstElementChild;
    retained.open = true;
    control.focus();
    updatePanel(panel, row("c", "最初") + row("a", "途中") + row("b", "更新後"));
    const result = {order:[...panel.children].map(el => el.dataset.detailKey),
      retained:panel.lastElementChild === retained, open:retained.open,
      focused:document.activeElement === control, label:control.textContent};
    panel.remove();
    return result;
  });
  assert.deepEqual(reordered, {order:["c", "a", "b"], retained:true, open:true, focused:true, label:"更新後"});

  const ciUpdates = await page.evaluate(async () => {
    const {updatePanel} = await import("/project/ui/panel.mjs");
    const {historyHTML} = await import("/project/ui/views.mjs");
    const {taskCatalog} = await import("/project/application/task-scope.mjs");
    const fixture = document.createElement("div");
    fixture.style.paddingBlock = "700px";
    const panel = fixture.appendChild(document.createElement("section"));
    document.body.append(fixture);
    const task = {id:"qa-ci-task", repositoryId:"qa-ci-repo", title:"架空の CI タスク"};
    const catalog = taskCatalog({tasks:[task]});
    const render = workflows => historyHTML([task], {now:0, byTask:new Map([
      [task.id, {ciRecords:workflows.map(workflow => ({
        pr:85, revision:"pr-head", sha:"a".repeat(40), workflow, status:"unknown",
        attempt:null, observedAt:null, jobs:[],
      }))}],
    ])}, catalog).html;
    try {
      updatePanel(panel, render(["retained", "existing"]));
      const row = panel.firstElementChild;
      const workflows = () => [...panel.querySelectorAll(".history-current > details")];
      const [detail] = workflows();
      const summary = detail.firstElementChild;
      detail.open = true;
      summary.focus({preventScroll:true});
      window.scrollBy({top:summary.getBoundingClientRect().top - 160, behavior:"instant"});
      const top = summary.getBoundingClientRect().top;
      const initial = {top, y:scrollY, width:innerWidth};
      const orders = [["inserted", "retained", "existing"], ["existing", "retained", "inserted"],
        ["retained", "inserted"]];
      const updates = orders.map(order => {
        updatePanel(panel, render(order));
        const current = workflows();
        const retained = current[order.indexOf("retained")];
        return {order, count:current.length, first:current[0].dataset.detailKey,
          sameRow:panel.firstElementChild === row, sameDetail:retained === detail,
          sameSummary:retained.firstElementChild === summary, open:retained.open,
          focused:document.activeElement === summary, top:retained.firstElementChild.getBoundingClientRect().top};
      });
      return {initial, updates};
    } finally {
      fixture.remove();
    }
  });
  assert.equal(ciUpdates.initial.width, 320);
  assert.ok(ciUpdates.initial.y > 600 && Math.abs(ciUpdates.initial.top - 160) <= 2, JSON.stringify(ciUpdates.initial));
  for (const update of ciUpdates.updates) {
    assert.equal(update.count, update.order.length);
    assert.ok(update.first.endsWith(":" + update.order[0] + ":qa-ci-task"), JSON.stringify(update));
    assert.ok(update.sameRow && update.sameDetail && update.sameSummary && update.open && update.focused &&
      Math.abs(update.top - ciUpdates.initial.top) <= 2, JSON.stringify({initial:ciUpdates.initial, update}));
  }

  for (const path of ["/project/?view=progress", "/project/work.html?view=projects", "/management"]) {
    await page.goto(origin + path);
    await page.waitForFunction(() => {
      const button = document.getElementById("filter-toggle");
      return !button.hidden && !button.disabled && button.hasAttribute("aria-label") &&
        button.getAttribute("aria-label").includes("適用中");
    });
    for (const scale of [100, 200]) {
      await page.evaluate(scale => { document.documentElement.style.fontSize = scale + "%"; }, scale);
      await openFilter();
      const geometry = () => dialog.evaluate(el => {
        const entries = el.querySelector("#filter-fields");
        const visible = id => {
          const bounds = el.querySelector(id).getBoundingClientRect();
          return bounds.top >= 0 && bounds.bottom <= innerHeight && bounds.left >= 0 && bounds.right <= innerWidth;
        };
        return {apply:visible("#filter-apply"), reset:visible("#filter-reset"),
          outer:el.scrollTop, clipped:el.scrollWidth > el.clientWidth,
          choices:entries.scrollHeight > entries.clientHeight};
      });
      assert.deepEqual(await geometry(), {apply:true, reset:true, outer:0, clipped:false, choices:true},
        path + " " + scale + "% 初期表示");
      await fields.evaluate(el => { el.scrollTop = el.scrollHeight; });
      assert.deepEqual(await geometry(), {apply:true, reset:true, outer:0, clipped:false, choices:true},
        path + " " + scale + "% 選択肢の末尾");
      await page.keyboard.press("Shift+Tab");
      assert.equal(await page.evaluate(() => document.activeElement.id), "filter-apply");
      await page.keyboard.press("Tab");
      assert.equal(await page.evaluate(() => document.activeElement.id), "filter-close");
      await dialog.locator("#filter-reset").click();
      assert.equal(await dialog.isVisible(), true);
      await dialog.locator("#filter-apply").click();
      assert.equal(await dialog.isVisible(), false);
    }
  }
  const forbiddenChrome = ".demo-label, .work-demo, #clock-time, #clock-toggle, #map-interval";
  const localRequests = [];
  page.on("request", request => {
    const url = new URL(request.url());
    if (url.origin === localOrigin) localRequests.push([request.method(), url.pathname]);
  });
  const original = await readFile(taskPath);
  const sourcePath = localOrigin + "/project/ui-source.json";
  const status = page.locator("#source-status");
  let releaseSource;
  const heldSource = new Promise(resolve => { releaseSource = resolve; });
  await page.route(sourcePath, async route => {
    await heldSource;
    await route.continue();
  }, {times:1});
  try {
    await page.goto(localOrigin + "/project/?view=overview");
    await status.waitFor({state:"visible"});
    assert.match(await status.textContent(), /確認しています|読み込/);
    assert.equal(await page.locator("#result-count").textContent(), "");
    assert.equal(await page.locator(forbiddenChrome).count(), 0);
  } finally { releaseSource(); }

  const selected = page.locator(`[data-branch-task="${task.id}"]`);
  await selected.waitFor();
  assert.equal(await page.locator("#page-name").evaluate(heading => {
    const text = document.createRange();
    text.selectNodeContents(heading);
    return text.getClientRects().length;
  }), 1, "320px で概要の見出しを 1 行に表示する");
  assert.equal(await page.locator("#branch-plot .branch-edge").count(), 0);
  assert.equal(await page.locator('[data-branch-task="HUB-024"]').count(), 0);
  await selected.evaluate(button => button.click());
  await page.locator("#open-task").click();
  await page.locator("#task-detail").waitFor();
  assert.match(await page.locator("#main").innerText(), /作業中/);
  assert.equal(await page.locator("#task-review").count(), 0);
  assert.equal(await page.locator("#full-path .run-detail").count(), 0);

  for (const [path, visible] of [
    ["/project/?view=progress", `[data-task-id="${task.id}"]`],
    ["/project/?view=history", "#history"],
    ["/project/work.html?view=search&q=" + task.id, `[data-task="${task.id}"]`],
    ["/project/work.html?view=projects", ".work-project-link"],
  ]) {
    await page.goto(localOrigin + path);
    const target = page.locator(visible).first();
    await target.waitFor();
    assert.equal(await page.evaluate(() => innerWidth), 320);
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1));
    assert.equal(await page.locator(forbiddenChrome).count(), 0);
    assert.doesNotMatch(await page.locator("#main").innerText(), /HUB-024|storage-secret-sentinel|private-ledger-link/);
    assert.equal(await page.locator(".agent-entry, .history-row, .work-action").count(), 0);
  }
  for (const width of [320, 390]) {
    await page.setViewportSize({width, height:568});
    await page.goto(localOrigin + "/project/?view=progress");
    const group = page.locator(`details[data-task-id="${task.id}"]`);
    const link = group.locator("..").getByRole("link", {name:/タスク詳細を開く/});
    await link.waitFor();
    const titlePosition = card => card.evaluate(el => {
      const summary = el.querySelector("summary");
      const heading = summary.querySelector(".hub-task-title");
      const badge = heading.querySelector(".hub-task-id");
      const title = heading.getBoundingClientRect();
      const label = badge.getBoundingClientRect();
      const chevron = summary.querySelector("svg").getBoundingClientRect();
      const detail = el.parentElement.querySelector(".agent-task-focus");
      const link = detail.getBoundingClientRect();
      const linkIcon = detail.querySelector("svg").getBoundingClientRect();
      const center = rect => rect.top + rect.height / 2;
      const lines = node => {
        const range = document.createRange();
        range.selectNodeContents(node);
        return [...range.getClientRects()];
      };
      const titleLines = lines(heading.firstChild);
      const badgeLines = lines(badge);
      const style = getComputedStyle(heading);
      const firstLine = title.top + parseFloat(style.paddingBlockStart) + parseFloat(style.lineHeight) / 2;
      const ink = document.createElement("canvas").getContext("2d");
      const inkCenter = (element, text, rect) => {
        const font = getComputedStyle(element);
        ink.font = `${font.fontWeight} ${font.fontSize} ${font.fontFamily}`;
        const metrics = ink.measureText(text);
        return rect.top + metrics.fontBoundingBoxAscent +
          (metrics.actualBoundingBoxDescent - metrics.actualBoundingBoxAscent) / 2;
      };
      return {x:title.x, y:title.y + scrollY, width:title.width,
        detailAtRight:link.width >= 44 && link.height >= 44 && summary.getBoundingClientRect().height >= 44 &&
          link.right === el.getBoundingClientRect().right && summary.getBoundingClientRect().right <= link.left &&
          chevron.right <= title.left,
        chevronOffset:center(chevron) - firstLine, linkOffset:center(linkIcon) - firstLine,
        titleLines:titleLines.length, badgeLines:badgeLines.length,
        titleInkOffset:inkCenter(heading, heading.firstChild.textContent[0], titleLines[0]) - firstLine,
        badgeCenterOffset:center(label) - firstLine,
        badgeInkOffset:badgeLines.length === 1 ? inkCenter(badge, badge.textContent, badgeLines[0]) - firstLine : null,
        badgeFits:label.right <= title.right + 0.1 && badgeLines.every(rect =>
          rect.left >= label.left && rect.right <= label.right && rect.top >= label.top && rect.bottom <= label.bottom),
      };
    });
    for (const scale of [100, 200]) {
      await page.evaluate(scale => { document.documentElement.style.fontSize = scale + "%"; }, scale);
      for (const label of [shortLabel, longLabel]) {
        const card = page.locator(`details[data-task-id="${label.id}"]`);
        assert.equal(await card.locator(".hub-task-id").textContent(), label.id);
        const position = await titlePosition(card);
        const context = `${width}px / ${scale}% / ${label === longLabel ? "長い見出し" : "短い見出し"}: ${JSON.stringify(position)}`;
        assert.ok(position.detailAtRight && position.badgeFits, context);
        assert.ok(Math.abs(position.chevronOffset) <= 0.1 && Math.abs(position.linkOffset) <= 0.1, context);
        assert.ok(Math.abs(position.titleInkOffset) <= 1, context);
        if (label === longLabel) assert.ok(position.titleLines > 1 && position.badgeLines > 1, context);
        else {
          assert.ok(position.titleLines === 1 && position.badgeLines === 1, context);
          if (width === 320 && scale === 200) assert.ok(position.badgeCenterOffset > 44, context);
          else {
            assert.ok(Math.abs(position.badgeCenterOffset) <= 1.5, context);
            assert.ok(Math.abs(position.badgeInkOffset - position.titleInkOffset) <= 2, context);
          }
        }
      }
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1));
    }
    await page.evaluate(() => { document.documentElement.style.fontSize = ""; });
    const closedTitle = await titlePosition(group);
    assert.ok(closedTitle.detailAtRight, `${width}px: ${JSON.stringify(closedTitle)}`);
    assert.equal(await group.locator(".hub-task-id").textContent(), task.id);
    assert.equal(await group.evaluate(el => el.open), false);
    const disclosure = group.locator(":scope > summary > svg");
    await disclosure.tap();
    assert.equal(await group.evaluate(el => el.open), true);
    assert.deepEqual(await titlePosition(group), closedTitle);
    await disclosure.tap();
    assert.equal(await group.evaluate(el => el.open), false);
    await link.locator("svg").tap();
    await page.locator("#task-detail").waitFor();
    assert.equal(await page.locator("#page-name .hub-task-id").textContent(), task.id);
    await page.locator("#task-back").tap();
    assert.equal(await group.evaluate(el => el.open), false);
    assert.equal(await link.evaluate(el => el === document.activeElement), true);
  }
  await page.setViewportSize({width:320, height:568});
  assert.deepEqual(await readFile(taskPath), original);
  assert.doesNotMatch(await page.evaluate(() => JSON.stringify([Object.entries(localStorage), Object.entries(sessionStorage)])),
    /storage-secret-sentinel|private-ledger-link|作業中のサンプル/);
  assert.ok(localRequests.some(([, path]) => path === "/project/ui-source.json"));
  const excluded = new Set(["/api/tasks", "/api/execution", "/project/adapters/ui-fixture.mjs", "/project/demo.mjs",
    "/project/adapters/synthetic.mjs", "/project/adapters/synthetic-ci.mjs", "/project/adapters/history-demo.mjs",
    "/project/application/demo-catalog.mjs", "/project/simulation/fixtures.mjs"]);
  assert.deepEqual(localRequests.filter(([method, path]) => !["GET", "HEAD"].includes(method) || excluded.has(path)), []);

  await page.goto(localOrigin + "/project/work.html?view=search");
  await page.locator(`[data-task="${task.id}"]`).waitFor();
  await writeData(taskPath, {...ledger, tasks:[]});
  await page.clock.runFor(6_000);
  await page.locator("#work-empty").waitFor();
  assert.match(await page.locator("#work-count").innerText(), /0 件/);
  assert.equal(await page.locator("#work-results .work-task").count(), 0);
  await unlink(taskPath);
  await page.clock.runFor(6_000);
  await page.waitForFunction(() => document.querySelector("#work-source-status")?.textContent.includes("接続できません"));
  assert.equal(await page.locator("#work-count").textContent(), "");
  await page.route(sourcePath, route => route.fulfill({json:{version:999, source:"local"}}));
  await page.goto(localOrigin + "/project/?view=overview");
  await page.waitForFunction(() => document.querySelector("#source-status")?.textContent.includes("読み込めません"));
  assert.equal(await page.locator("#branch-view").isVisible(), false);
  assert.equal(await page.locator(forbiddenChrome).count(), 0);
  assert.deepEqual(errors, []);
  console.log("Edge 320×568: 通常更新、実行の追加、CI ワークフローの更新、履歴、絞り込み（100% / 200%）、通常データの画面・空・未接続・エラー・保存境界。320px・390px: タスク見出しの先頭行と ID の配置（100% / 200%）、展開、詳細への移動と復帰。");
  await page.close();
  const manyTasks = Array.from({length:36}, (_, index) => ({...task,
    id:"demo-refresh-" + index, title:"更新確認用の架空タスク " + index}));
  await writeData(taskPath, {...ledger, tasks:manyTasks});
  const refresh = await browser.newPage();
  refresh.on("pageerror", error => errors.push(error.message));
  await refresh.clock.install();
  await refresh.clock.pauseAt(new Date(Date.now() + 5_000));
  const stale = refresh.getByRole("status").filter({hasText:"前回のデータを表示中"});
  const refreshFault = async kind => {
    const started = faultOnNextRead(kind);
    await refresh.clock.runFor(5_000);
    const {closed} = await started;
    if (kind !== "http") await refresh.clock.runFor(4_000);
    await stale.waitFor();
    await closed;
  };
  const rememberDom = (node, focusSelector) => node.evaluate((el, selector) => {
    const focus = selector ? el.querySelector(selector) : el;
    focus.focus({preventScroll:true});
    window.refreshState = {el, focus, y:scrollY, url:location.href,
      left:document.querySelector("#branch-plot")?.scrollLeft};
  }, focusSelector);
  const assertDom = async node => assert.ok(await node.evaluate(el => {
    const {el:old, focus, y, url, left} = window.refreshState;
    return el === old && focus === document.activeElement && scrollY === y && location.href === url &&
      document.querySelector("#branch-plot")?.scrollLeft === left;
  }));
  const recover = async (node, stalled = false) => {
    await refresh.clock.runFor(stalled ? 1_000 : 5_000);
    await stale.waitFor({state:"hidden"});
    await assertDom(node);
  };
  for (const width of [320, 390]) {
    await refresh.setViewportSize({width, height:568});
    await refresh.goto(localOrigin + "/project/");
    const chosen = refresh.locator('[data-branch-task="demo-refresh-8"]');
    await chosen.waitFor();
    await chosen.evaluate(button => button.click());
    await rememberDom(chosen);
    await refreshFault("headers");
    assert.equal(await chosen.getAttribute("aria-pressed"), "true");
    await assertDom(chosen);
    await recover(chosen, true);
    assert.equal(await chosen.getAttribute("aria-pressed"), "true");

    await refresh.goto(localOrigin + "/project/?view=progress");
    const card = refresh.locator('details[data-task-id="demo-refresh-27"]');
    await card.locator("summary").click();
    await rememberDom(card, "summary");
    assert.ok(await refresh.evaluate(() => scrollY > 500));
    for (const kind of ["http", "body"]) {
      await refreshFault(kind);
      assert.equal(await card.evaluate(el => el.open), true);
      await assertDom(card);
      await recover(card, kind === "body");
      assert.equal(await card.evaluate(el => el.open), true);
    }

    await card.locator("..").getByRole("link", {name:/タスク詳細を開く/}).click();
    const back = refresh.locator("#task-back");
    await back.waitFor();
    await rememberDom(back);
    await refreshFault("http");
    await assertDom(back);
    await recover(back);

    await refresh.goto(localOrigin + "/project/work.html?view=search");
    const row = refresh.locator('[data-task="demo-refresh-27"]');
    await row.scrollIntoViewIfNeeded();
    await rememberDom(row, ".work-task-link");
    assert.ok(await refresh.evaluate(() => scrollY > 500));
    await refreshFault("http");
    await assertDom(row);
    await recover(row);
  }

  const invalidate = async (code, body, expected) => {
    const reading = faultOnNextRead("http", code, body);
    await refresh.clock.runFor(5_000);
    await reading;
    await refresh.locator("#source-status").filter({hasText:expected}).waitFor();
    assert.equal(await stale.count(), 0);
    assert.equal(await refresh.locator("#branch-plot [data-branch-task]").count(), 0);
    const transient = faultOnNextRead("http");
    await refresh.clock.runFor(5_000);
    await transient;
    await refresh.locator("#source-status").filter({hasText:"読み込めません"}).waitFor();
    assert.equal(await stale.count(), 0);
    await refresh.clock.runFor(5_000);
    await refresh.locator("#branch-plot [data-branch-task]").first().waitFor();
  };
  await refresh.goto(localOrigin + "/project/");
  await refresh.locator("#branch-plot [data-branch-task]").first().waitFor();
  await invalidate(401, {}, "閲覧が許可されていません");
  await invalidate(403, {}, "閲覧が許可されていません");
  await invalidate(503, {version:1, source:"unavailable"}, "接続できません");
  await invalidate(200, {version:1, source:"local", catalog:{}}, "読み込めません");

  const firstFailure = faultOnNextRead("http");
  await refresh.goto(localOrigin + "/project/");
  await firstFailure;
  await refresh.locator("#source-status").filter({hasText:"読み込めません"}).waitFor();
  assert.equal(await stale.count(), 0);
  assert.equal(await refresh.locator("#branch-view").isVisible(), false);
  assert.equal(await refresh.locator("#result-count").textContent(), "");
  await refresh.clock.runFor(5_000);
  await refresh.locator("#branch-plot [data-branch-task]").first().waitFor();
  assert.deepEqual(errors, []);
  await refresh.close();
  await unlink(taskPath);
  console.log("Edge 320・390×568: 概要・進捗・タスク詳細・作業の更新失敗と復帰、応答・本文の期限、権限・未接続・無効データ・初回失敗");
} finally {
  try { await browser?.close(); }
  finally {
    for (const listener of [server, local]) {
      listener.closeAllConnections();
      if (listener.listening) await new Promise(resolve => listener.close(resolve));
    }
  }
}
