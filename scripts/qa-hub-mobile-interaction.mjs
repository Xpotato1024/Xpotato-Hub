import assert from "node:assert/strict";
import {once} from "node:events";
import {createServer as createHTTPServer} from "node:http";
import {mkdtemp} from "node:fs/promises";
import {isAbsolute, join} from "node:path";
import {pathToFileURL} from "node:url";
import {createServer} from "../apps/local-hub/server.mjs";

const [playwright, executablePath, tempRoot] = process.argv.slice(2);
assert.ok([playwright, executablePath, tempRoot].every(path => path && isAbsolute(path)),
  "Playwright Core の index.mjs、Edge、登録済み一時ルートを絶対パスで指定してください");
const temp = await mkdtemp(join(tempRoot, "mobile-interaction-"));
process.env.TEMP = process.env.TMP = process.env.TMPDIR = temp;
const {chromium, devices} = await import(pathToFileURL(playwright));

const projects = Array.from({length:24}, (_, i) => ({id:"fixture-" + i, name:"架空プロジェクト " + i}));
const app = createServer(join(temp, "unused-data.json"));
const server = createHTTPServer((req, res) => {
  if (req.url.startsWith("/api/local/runner-management")) {
    res.writeHead(200, {"Content-Type":"application/json"});
    res.end(JSON.stringify({status:"snapshot", projects, endpoints:[]}));
  } else app.emit("request", req, res);
});
const errors = [];
let browser;
try {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const origin = "http://127.0.0.1:" + server.address().port;
  browser = await chromium.launchPersistentContext(join(temp, "edge"), {
    ...devices["iPhone SE"], viewport:{width:320, height:568}, executablePath, headless:true,
    serviceWorkers:"block",
    args:["--disable-background-networking", "--disable-component-update", "--no-first-run",
      "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1"],
  });
  await browser.route("**/*", route => route.request().url().startsWith(origin + "/") ? route.continue() : route.abort());
  const page = browser.pages()[0];
  page.on("pageerror", error => errors.push(error.message));
  const dialog = page.locator("#project-filter");
  const fields = page.locator("#filter-fields");
  const toggle = page.locator("#filter-toggle");
  const openFilter = async () => {
    await toggle.evaluate(button => button.click());
    assert.equal(await dialog.evaluate(el => el.matches(":modal")), true);
  };

  await page.clock.install();
  await page.goto(origin + "/project/?view=progress");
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
  assert.ok(before.y > 600, "実行カードの奥までスクロールしてから更新する");
  await page.clock.runFor(35_000);
  const after = await page.evaluate(key => {
    const el = document.querySelector('[data-focus-key="' + CSS.escape(key) + '"]');
    return {y:scrollY, top:el.getBoundingClientRect().top, same:el === window.qaSummary,
      focused:document.activeElement === el, open:el.parentElement.open && window.qaGroup.open,
      runs:el.closest(".agent-task-group").querySelectorAll(".agent-entry").length};
  }, before.key);
  assert.ok(after.y > 600 && Math.abs(after.top - before.top) <= 2, JSON.stringify({before, after}));
  assert.ok(after.same && after.focused && after.open, JSON.stringify(after));

  const during = await page.evaluate(() => scrollY);
  await openFilter();
  const checkbox = fields.locator('input[data-filter-field]:not([value=""])').first();
  await checkbox.check();
  await fields.evaluate(el => { el.scrollTop = 100; });
  const modalBefore = await fields.evaluate(el => ({top:el.scrollTop, y:scrollY}));
  assert.ok(modalBefore.top > 0 && modalBefore.y === during);
  const clockBefore = await page.locator("#clock-time").getAttribute("datetime");
  await page.locator("#agent-map").evaluate(el => { window.qaMarkup = el.lastMarkup; });
  await page.clock.runFor(25_000);
  assert.notEqual(await page.locator("#clock-time").getAttribute("datetime"), clockBefore);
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
  await group.locator(".agent-task-focus").evaluate(link => link.click());
  assert.equal(await page.evaluate(() => scrollY), 0, "明示的な遷移は先頭を表示する");
  await page.goBack();
  assert.ok(await page.evaluate(() => scrollY > 600), "履歴から一覧に戻ると閲覧位置が復元される");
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
    const fixture = document.createElement("div");
    fixture.style.paddingBlock = "700px";
    const panel = fixture.appendChild(document.createElement("section"));
    document.body.append(fixture);
    const task = {id:"qa-ci-task", repositoryId:"qa-ci-repo", title:"架空の CI タスク"};
    const render = workflows => historyHTML([task], {now:0, byTask:new Map([
      [task.id, {ciRecords:workflows.map(workflow => ({
        pr:85, revision:"pr-head", sha:"a".repeat(40), workflow, status:"unknown",
        attempt:null, observedAt:null, jobs:[],
      }))}],
    ])}).html;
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
  assert.deepEqual(errors, []);
  console.log("Edge 320×568: 通常更新、実行の追加、CI ワークフローの追加・並べ替え・削除、絞り込み中の更新、履歴、3 画面の操作列（100% / 200%）");
} finally {
  try { await browser?.close(); }
  finally { if (server.listening) await new Promise(resolve => server.close(resolve)); }
}
