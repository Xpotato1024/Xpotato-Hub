import assert from "node:assert/strict";
import {isAbsolute, join} from "node:path";
import {pathToFileURL} from "node:url";
import {DatabaseSync} from "node:sqlite";
import {createServer} from "../apps/local-hub/server.mjs";

// No listener is started. Playwright fulfills requests using the normal Hub handler.
const {HUB_QA_PLAYWRIGHT, HUB_QA_EDGE, TEMP} = process.env;
for (const value of [HUB_QA_PLAYWRIGHT, HUB_QA_EDGE, TEMP]) assert.ok(value && isAbsolute(value));
const {chromium} = await import(pathToFileURL(HUB_QA_PLAYWRIGHT));
const snapshot = join(TEMP, "gui-runner-fixture.sqlite");
const db = new DatabaseSync(snapshot);
db.exec(`
  CREATE TABLE IF NOT EXISTS runners(runner TEXT PRIMARY KEY, state TEXT);
  CREATE TABLE IF NOT EXISTS tasks(runner TEXT, work_id TEXT, started_at INTEGER, completed_at INTEGER, brief TEXT);
  DELETE FROM tasks;
  DELETE FROM runners;
  INSERT INTO runners VALUES ('fixture-a', 'active'), ('fixture-b', 'pending');
  INSERT INTO tasks VALUES ('fixture-a', 'fixture-work', 100000, NULL, 'unclassified fixture');
`);
db.close();
const hub = createServer(join(TEMP, "unused-fixture.json"), {runnerSnapshotPath:snapshot});
const request = hub.listeners("request")[0];
const origin = "http://127.0.0.1:48123";
const context = await chromium.launchPersistentContext(join(TEMP, "edge-profile"), {
  executablePath:HUB_QA_EDGE,
  headless:true,
  offline:true,
  args:["--disable-background-networking", "--disable-component-update", "--disable-sync"],
  serviceWorkers:"block",
  viewport:{width:1280, height:900},
});

const errors = [];
const page = context.pages()[0];
page.setDefaultTimeout(8000);
await context.addInitScript(() => {
  document.addEventListener("DOMContentLoaded", () => {
    if (innerWidth <= 320) document.documentElement.style.fontSize = "200%";
  }, {once:true});
});
page.on("pageerror", error => errors.push(error.message));
await context.route("**/*", async route => {
  const url = new URL(route.request().url());
  if (url.origin !== origin) return route.abort();
  const headers = {...route.request().headers(), host:url.host};
  const req = {url:url.pathname + url.search, method:route.request().method(), headers,
    socket:{localPort:Number(url.port), remoteAddress:"127.0.0.1"}};
  const response = await new Promise((resolve, reject) => {
    let status;
    const headers = {};
    const res = {
      setHeader(name, value) { headers[name] = value; },
      writeHead(code, fields) { status = code; Object.assign(headers, fields); },
      end(body) { resolve({status, headers, body}); },
    };
    Promise.resolve(request(req, res)).catch(reject);
  });
  if (response.status >= 400) errors.push(response.status + " " + req.url);
  await route.fulfill(response);
});

const options = () => page.locator("#project-filter");
const choice = (field, value) => options().locator(`input[data-filter-field="${field}"][value="${value}"]`);
const openFilter = () => page.locator("#filter-toggle").press("Enter");
const open = path => page.goto(origin + path);
const visible = async selector => page.locator(selector).first().waitFor({state:"visible"});
const idText = async (selector, expected) => {
  assert.equal(await page.locator(selector).locator(".hub-task-id").first().textContent(), expected);
};
const fit = async () => {
  const layout = await page.evaluate(() => ({
    viewport:document.documentElement.clientWidth,
    document:document.documentElement.scrollWidth,
    controls:[...document.querySelectorAll(".hub-header-row > *")].map(node => {
      const r = node.getBoundingClientRect();
      return {width:r.width, height:r.height, y:r.y + r.height / 2};
    }),
  }));
  assert.ok(layout.document <= layout.viewport + 1, JSON.stringify(layout));
  assert.ok(layout.controls.slice(1).every(control => control.width >= 44 && control.height >= 44));
  assert.ok(layout.controls.every(control => control.y === layout.controls[0].y));
  const lowContrast = await page.evaluate(() => {
    const canvas = document.createElement("canvas");
    canvas.width = canvas.height = 1;
    const context = canvas.getContext("2d", {willReadFrequently:true});
    const paint = color => {
      context.fillStyle = color;
      context.fillRect(0, 0, 1, 1);
    };
    const luminance = () => Array.from(context.getImageData(0, 0, 1, 1).data.slice(0, 3))
      .map(value => value / 255)
      .map(value => value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4)
      .reduce((sum, value, index) => sum + value * [0.2126, 0.7152, 0.0722][index], 0);
    return [...document.querySelectorAll(".hub-task-scope, .hub-task-id")].filter(node => node.getClientRects().length)
      .filter(node => {
        const backgrounds = [];
        for (let ancestor = node; ancestor; ancestor = ancestor.parentElement) {
          backgrounds.push(getComputedStyle(ancestor).backgroundColor);
        }
        paint("white");
        backgrounds.reverse().forEach(paint);
        const paper = luminance();
        paint(getComputedStyle(node).color);
        const ink = luminance();
        return (Math.max(ink, paper) + 0.05) / (Math.min(ink, paper) + 0.05) < 4.5;
      }).map(node => node.textContent);
  });
  assert.deepEqual(lowContrast, []);
};

try {
  for (const width of [1280, 320]) {
    await page.setViewportSize({width, height:900});
    await open("/project/?project=hub&task=HUB-024");
    await visible('[data-branch-task="HUB-024"]');
    await fit();
    if (width === 320) {
      const pan = await page.locator("#branch-plot").evaluate(plot => {
        const y = window.scrollY;
        plot.scrollLeft = 40;
        return {plot:plot.scrollLeft, page:window.scrollX, y:window.scrollY - y};
      });
      assert.ok(pan.plot > 0 && pan.page === 0 && pan.y === 0);
    }
    await idText('[data-branch-task="HUB-024"]', "HUB-024");
    assert.equal(await page.locator('[data-branch-task="HUB-024"] .github-project-mark').count(), 1);
    await openFilter();
    assert.equal(await page.locator(":focus").getAttribute("id"), "filter-close");
    await page.keyboard.press("Shift+Tab");
    assert.equal(await page.locator(":focus").getAttribute("id"), "filter-apply");
    await choice("activity", "active").press("Space");
    await page.keyboard.press("Escape");
    assert.equal(await page.locator(":focus").getAttribute("id"), "filter-toggle");
    await openFilter();
    assert.equal(await choice("activity", "active").isChecked(), false);
    await choice("activity", "active").press("Space");
    await page.keyboard.press("Enter");
    assert.equal(new URL(page.url()).searchParams.get("activity"), "active");
    const graph = await page.locator("#branch-plot").evaluate(plot => ({
      ids:[...plot.querySelectorAll("[data-branch-task]")].map(node => node.dataset.branchTask),
      edges:[...plot.querySelectorAll(".branch-edge")].map(node => [node.dataset.from, node.dataset.to]),
      x:plot.clientWidth, scroll:plot.scrollWidth,
    }));
    assert.ok(graph.edges.every(([from, to]) => graph.ids.includes(from) && graph.ids.includes(to)));
    if (width === 320) assert.ok(graph.scroll >= graph.x);
    await page.locator('[data-zoom="in"]').press("Enter");
    await visible("#open-task");
    await page.locator("#open-task").press("Enter");
    await visible("#task-detail");
    await idText("#page-name", "HUB-024");
    await fit();
    await page.locator("#task-back").press("Enter");
    await visible("#branch-view");
    assert.equal(new URL(page.url()).searchParams.get("activity"), "active");
    assert.equal(await page.locator(":focus").getAttribute("id"), "open-task");
    assert.equal(await page.locator('[data-zoom="reset"]').textContent(), "125%");
  }
  await page.setViewportSize({width:1280, height:900});
  await open("/project/index.html?f=1&view=overview&mode=task&task=HUB-024&owner=fixture-person");
  await visible("#task-route-notice");
  assert.equal(await page.locator("#task-detail").isVisible(), false);
  await open("/project/index.html?f=1&view=progress&owner=fixture-person&repository=repo%3Aviewer%3Asim");
  await visible("#task-list .editorial-row");
  assert.equal(await page.locator("#task-list .editorial-row").count(), 1);
  await idText("#task-list", "VIEW-013");
  assert.equal(await page.locator("#task-list .github-project-mark").count(), 0);
  await page.locator('[data-page="agents"]').press("Enter");
  await visible("#agent-map");
  assert.equal(new URL(page.url()).searchParams.get("owner"), "fixture-person");

  await open("/project/index.html?f=1&view=agents&model=GPT-6.2+sol&role=テスト");
  await visible("#no-filter-results");
  assert.equal(await page.locator(".agent-entry").count(), 0);
  await open("/project/index.html?f=1&view=history&ci=failure&review=changes");
  await visible("#review-list .history-task");
  assert.equal(await page.locator("#review-list .history-row").count(), 1);
  await idText("#review-list", "HUB-027");
  await page.locator("#review-list .history-task").press("Enter");
  await visible("#task-detail");
  await page.locator("#task-back").press("Enter");
  await visible("#review-list .history-task");
  assert.equal(new URL(page.url()).searchParams.get("review"), "changes");

  await open("/project/work.html?f=1&view=search&owner=fixture-person&q=Ｓｉｍ+＃１２２");
  await visible("#work-results .work-task-link");
  await idText("#work-results", "VIEW-013");
  await page.locator("#work-results .work-task-link").press("Enter");
  await visible("#task-detail");
  await page.goBack();
  await visible("#work-results .work-task-link");
  assert.equal(await page.locator("#work-query").inputValue(), "Ｓｉｍ ＃１２２");
  assert.equal(await page.locator(":focus").getAttribute("data-focus-key"), "work-task:task:viewer:sim:pr:122");

  await open("/project/work.html?f=1&view=attention&decision=handoff");
  await visible("#work-results .work-task-link");
  await idText("#work-results", "VIEW-013");
  await page.locator("#work-results .work-action").press("Enter");
  await visible('#back-to-map[href*="mode=task"]');
  await page.locator("#back-to-map").press("Enter");
  await visible("#task-detail");
  await page.locator("#task-back").press("Enter");
  await visible("#work-results .work-task-link");
  assert.equal(new URL(page.url()).searchParams.get("decision"), "handoff");

  await open("/project/work.html?f=1&view=projects");
  await visible("#work-results .work-project-link");
  assert.equal(await page.locator("#work-results .github-project-mark").count(), 1);
  assert.equal(await page.locator("#work-results .work-project-link").count(), 2);
  await open("/management#project=");
  await visible(".management-card");
  assert.equal(await page.locator(".management-card").count(), 2);
  assert.equal(await page.locator(".management-work li").count(), 0);
  await openFilter();
  await page.locator("#filter-reset").press("Enter");
  await choice("registration", "active").press("Space");
  await page.locator("#filter-apply").press("Enter");
  await page.locator(".management-card").last().locator(".management-work li").waitFor();
  assert.equal(await page.locator(".management-card").count(), 1);
  await page.setViewportSize({width:320, height:900});
  for (const [path, target] of [
    ["/project/index.html?f=1&view=progress", ".editorial-row"],
    ["/project/index.html?f=1&view=agents", ".agent-entry"],
    ["/project/index.html?f=1&view=history", ".history-current"],
    ["/project/work.html?f=1&view=attention", ".work-task-link"],
    ["/project/work.html?f=1&view=search", ".work-task-link"],
    ["/project/work.html?f=1&view=projects", ".work-project-link"],
    ["/management", ".management-card"],
  ]) {
    await open(path);
    await visible(target + " >> nth=0");
    assert.equal(await page.locator("html").evaluate(node => node.style.fontSize), "200%");
    await fit();
    await openFilter();
    assert.equal(await page.locator(":focus").getAttribute("id"), "filter-close");
    assert.ok(await options().evaluate(node => node.scrollWidth <= node.clientWidth + 1));
    await page.keyboard.press("Escape");
  }
  assert.deepEqual(errors, []);
  console.log("Edge: graph, progress, agents, PR/CI, search, Attention, Projects, management and task details");
} finally {
  await context.close();
}
