import assert from "node:assert/strict";
import {readFile} from "node:fs/promises";
import test from "node:test";
import {pathToFileURL} from "node:url";

const {HUB_QA_EDGE, HUB_QA_PLAYWRIGHT} = process.env;
test("詳細から検索に戻り、クリア前後の所属と検索語を復元する", {
  skip: !(HUB_QA_EDGE && HUB_QA_PLAYWRIGHT), timeout: 30_000,
}, async t => {
  const {chromium} = await import(pathToFileURL(HUB_QA_PLAYWRIGHT));
  const browser = await chromium.launch({executablePath:HUB_QA_EDGE});
  t.after(() => browser.close());
  const page = await browser.newPage({serviceWorkers:"block"});
  page.setDefaultTimeout(4000);
  const base = "http://127.0.0.1/project/";
  await page.route("**/*", async route => {
    const url = new URL(route.request().url());
    if (!url.href.startsWith(base)) return route.abort();
    const file = url.pathname.slice("/project/".length);
    const type = {mjs:"text/javascript", css:"text/css", html:"text/html"}[file.split(".").pop()];
    if (!type) return route.abort();
    let body = await readFile(new URL(file, import.meta.url), "utf8");
    if (url.href === base + "app.mjs" || url.href === base + "work.mjs") {
      const autoMount = /if \(typeof document !== "undefined"\) mount\(document, window\);\s*$/;
      assert.match(body, autoMount);
      body = body.replace(autoMount, `import {createFixtureSource} from "./adapters/ui-fixture.mjs";
mount(document, window, {uiSource:createFixtureSource(window)});`);
    }
    if (file === "adapters/synthetic.mjs") body += `
      projects.push({id:"atlas", name:"Atlas", ownerId:"fixture-org", origin:{kind:"hub"}});
      tasks.push({...tasks[0], id:"ATL-001", code:"ATL-001", hubTaskId:"ATL-001", projectId:"atlas"});
    `;
    return route.fulfill({body, contentType:type});
  });
  const scope = "view=search&f=1&owner=fixture-org&repository=repo-hub&project=github-project-v2%3Afixture-project-v2-hub";
  const clear = base + "work.html?" + scope;
  const exact = clear + "&q=HUB-026";
  const input = page.locator("#work-query");
  async function check(url) {
    await page.waitForURL(url);
    await page.locator(".work-task").first().waitFor();
    assert.deepEqual(await page.locator(".work-task").evaluateAll(rows => rows.map(r => r.dataset.task)),
      url === exact ? ["HUB-026"] : ["HUB-021","HUB-024","HUB-025","HUB-026","HUB-027","HUB-028"]);
    const summary = await page.locator("#work-scope").innerText();
    assert.match(summary, /デモ組織 \/ project-overview.*デモ組織 \/ Xpotato Hub/);
    assert.equal(await input.inputValue(), url === exact ? "HUB-026" : "");
  }
  await page.goto(base + "work.html?view=search&f=1");
  await page.locator('[data-task="ATL-001"]').waitFor();
  for (const [id, label] of [["ATL-001","デモ組織 / Atlas"], ["VIEW-012","デモ研究者 / 実験レポート"]]) {
    assert.equal(await page.locator(`[data-task="${id}"] .hub-task-scope`).innerText(), label);
  }
  await page.goto(clear);
  await check(clear);
  await input.fill("HUB-026");
  await input.press("Enter");
  await check(exact);
  await page.locator(".work-task-link").click();
  await page.locator("#task-back").waitFor();
  assert.equal(new URL(page.url()).searchParams.get("task"), "HUB-026");
  assert.equal(new URL(page.url()).searchParams.get("fromWork"), "./work.html?" + scope + "&q=HUB-026");
  await page.reload();
  await page.locator("#task-back").waitFor();
  assert.equal(await page.locator("#task-back").getAttribute("href"), "./work.html?" + scope + "&q=HUB-026");
  await page.locator("#task-back").click();
  await check(exact);
  await page.locator("#work-clear-query").click();
  await check(clear);
  await page.goBack();
  await check(exact);
  await input.focus();
  await page.goForward();
  await check(clear);
  await page.reload();
  await check(clear);
});
