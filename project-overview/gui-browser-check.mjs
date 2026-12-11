import assert from "node:assert/strict";
import {readFile} from "node:fs/promises";
import {isAbsolute, join} from "node:path";
import {pathToFileURL} from "node:url";
import {DatabaseSync} from "node:sqlite";
import {createServer} from "../apps/local-hub/server.mjs";
import {agentCheckpointsHTML} from "./ui/agent-checkpoints.mjs";
import {createOverviewRequestHandler} from "./server.mjs";
import {fixtureBrowserAssets} from "./adapters/fixture-browser-assets.mjs";

// No listener is started. Playwright fulfills requests using the normal Hub handler.
const {HUB_QA_PLAYWRIGHT, HUB_QA_EDGE, TEMP} = process.env;
for (const value of [HUB_QA_PLAYWRIGHT, HUB_QA_EDGE, TEMP]) assert.ok(value && isAbsolute(value));
const {chromium} = await import(pathToFileURL(HUB_QA_PLAYWRIGHT));
const snapshot = join(TEMP, "gui-runner-fixture.sqlite");
const db = new DatabaseSync(snapshot);
db.exec(`
  CREATE TABLE IF NOT EXISTS runners(runner TEXT PRIMARY KEY, state TEXT, cert_until INTEGER);
  CREATE TABLE IF NOT EXISTS tasks(runner TEXT, work_id TEXT, started_at INTEGER, completed_at INTEGER, brief TEXT);
`);
if (!db.prepare("PRAGMA table_info(runners)").all().some(column => column.name === "cert_until")) {
  db.exec("ALTER TABLE runners ADD COLUMN cert_until INTEGER");
}
const now = Date.now();
db.exec(`
  DELETE FROM tasks;
  DELETE FROM runners;
  INSERT INTO runners (runner, state, cert_until) VALUES
    ('fixture-a', 'active', ${now + 86400000}),
    ('fixture-b', 'pending', NULL),
    ('fixture-expired', 'active', ${now - 86400000});
  INSERT INTO tasks VALUES ('fixture-a', 'fixture-work', 100000, NULL, 'unclassified fixture');
`);
db.close();
const hub = createServer(join(TEMP, "unused-fixture.json"), {runnerSnapshotPath:snapshot});
const request = hub.listeners("request")[0];
const fixtureRequest = createOverviewRequestHandler({env:{}});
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
async function preparePage() {
  page.setDefaultTimeout(8000);
  await context.addInitScript(() => {
    document.addEventListener("DOMContentLoaded", () => {
      if (innerWidth <= 360) document.documentElement.style.fontSize = "200%";
    }, {once:true});
  });
  page.on("pageerror", error => errors.push(error.message));
  page.on("console", message => {
    if (message.type() === "error") errors.push(message.text());
  });
  await context.route("**/*", async route => {
    const url = new URL(route.request().url());
    if (url.origin !== origin) return route.abort();
    if (url.href === origin + "/project/app.mjs" || url.href === origin + "/project/work.mjs") {
      const app = await readFile(new URL("." + url.pathname.slice("/project".length), import.meta.url), "utf8");
      const autoMount = /if \(typeof document !== "undefined"\) mount\(document, window\);\s*$/;
      assert.match(app, autoMount);
      const body = app.replace(autoMount, `import {createFixtureSource} from "./adapters/ui-fixture.mjs";
mount(document, window, {uiSource:createFixtureSource(window)});`);
      return route.fulfill({body, contentType:"text/javascript"});
    }
    const headers = {...route.request().headers(), host:url.host};
    const req = {url:url.pathname + url.search, method:route.request().method(), headers,
      socket:{localPort:Number(url.port), remoteAddress:"127.0.0.1"}};
    const response = await new Promise((resolve, reject) => {
      let status;
      const headers = {};
      const res = {
        setHeader(name, value) { headers[name] = value; },
        writeHead(code, fields) { status = code; Object.assign(headers, fields); },
        end(body) { resolve({status:status ?? this.statusCode, headers, body}); },
      };
      const fixtureAsset = req.url.startsWith("/project/") &&
        fixtureBrowserAssets.has(req.url.slice("/project".length));
      Promise.resolve(fixtureAsset ? fixtureRequest(req, res, req.url.slice("/project".length)) : request(req, res)).catch(reject);
    });
    if (response.status >= 400) errors.push(response.status + " " + req.url);
    await route.fulfill(response);
  });
}

const options = () => page.locator("#project-filter");
const choice = (field, value) => options().locator(`input[data-filter-field="${field}"][value="${value}"]`);
const pressChoice = async (field, value) => {
  const input = choice(field, value);
  const group = input.locator("xpath=ancestor::details[1]");
  if (!await group.evaluate(node => node.open)) await group.locator(":scope > summary").click();
  await input.press("Space");
};
const openFilter = async () => {
  const toggle = page.locator("#filter-toggle:enabled");
  await toggle.waitFor();
  await toggle.press("Enter");
  await options().waitFor();
};
const open = path => page.goto(origin + path);
const visible = async selector => page.locator(selector).first().waitFor({state:"visible"});
const idText = async (selector, expected) => {
  assert.equal(await page.locator(selector).locator(".hub-task-id").first().textContent(), expected);
};
const assertCISpacing = async disclosure => {
  const detail = disclosure.locator('.ci-detail');
  const rows = detail.locator('li');
  assert.ok(await rows.count() > 0);
  for (const row of await rows.all()) {
    const layout = await row.evaluate(node => {
      const state = node.querySelector('.ci-job-state').getBoundingClientRect();
      const time = node.querySelector('.ci-job-time').getBoundingClientRect();
      return {horizontal:time.left - state.right, vertical:time.top - state.bottom,
        rem:parseFloat(getComputedStyle(document.documentElement).fontSize)};
    });
    assert.ok(layout.horizontal >= layout.rem * .75 - .5 || layout.vertical >= layout.rem * .5 - .5,
      JSON.stringify(layout));
  }
  const sha = detail.locator('code');
  assert.match(await sha.textContent(), /^[a-f0-9]{40}$/);
  assert.equal(await sha.evaluate(node => {
    const range = document.createRange();
    range.selectNodeContents(node);
    const selection = window.getSelection();
    selection.removeAllRanges();
    selection.addRange(range);
    const selected = selection.toString();
    selection.removeAllRanges();
    return getComputedStyle(node).userSelect !== 'none' && selected === node.textContent;
  }), true);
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
  assert.equal(await page.locator(".demo-label, .work-demo, #clock-time, #clock-toggle, #map-interval").count(), 0);
};

function readCheckpointRail(line) {
  const direction = getComputedStyle(line).flexDirection;
  const horizontal = direction === "row";
  const axis = horizontal ? "width" : "height";
  const border = horizontal ? "borderBlockStart" : "borderInlineStart";
  const fill = getComputedStyle(line, "::before");
  const remainder = getComputedStyle(line, "::after");
  return {interval:line.dataset.interval, direction, length:line.getBoundingClientRect()[axis],
    fill:parseFloat(fill[axis]), stroke:parseFloat(fill[border + "Width"]), style:fill[border + "Style"],
    remainderStyle:remainder[border + "Style"]};
}

function assertCheckpointRail(rail, [interval, percent]) {
  const evidence = JSON.stringify(rail);
  assert.equal(rail.interval, interval, evidence);
  assert.equal(rail.style, interval === "underway" ? "dashed" : "solid", evidence);
  assert.equal(rail.remainderStyle, "solid", evidence);
  assert.ok(rail.length > 0 && rail.stroke > 0, evidence);
  assert.ok(Math.abs(rail.fill - rail.length * percent / 100) < 0.125, evidence);
}

try {
  await preparePage();
  const done = {label:"開始", state:"done"};
  const active = {status:"active", freshness:"fresh"};
  const cases = [
    {started:true, expected:["underway", 50]},
    {started:true, progressPercent:0, expected:["measured", 0]},
    {progressPercent:28.5, expected:["measured", 28.5]},
    {progressPercent:100, expected:["upcoming", 0]},
    {started:true, progressPercent:100, expected:["underway", 50]},
    {expected:["upcoming", 0]},
    {started:true, progressPercent:28.5, freshness:"expired", expected:["upcoming", 0]},
  ];
  const tracks = cases.map(({started, progressPercent, freshness = active.freshness}) => agentCheckpointsHTML([
    done, {...done, label:"到達"}, {label:"作業", state:"current", started, progressPercent},
    {label:"確認", state:"pending"},
  ], {...active, freshness})).join("");
  await page.setContent(`<!doctype html><link rel="stylesheet" href="${origin}/project/styles.css">
    <link rel="stylesheet" href="${origin}/project/ui/progress.css">${tracks}`);
  const rails = page.locator(".agent-checkpoint-line");
  for (const [width, direction] of [[800, "row"], [140, "column"]]) {
    await page.evaluate(width => { document.body.style.width = width + "px"; }, width);
    const expected = cases.flatMap(({expected}) => [["reached", 100], expected, ["upcoming", 0]]);
    assert.equal(await rails.count(), expected.length);
    for (const [index, interval] of expected.entries()) {
      const rail = await rails.nth(index).evaluate(readCheckpointRail);
      assert.equal(rail.direction, direction);
      assertCheckpointRail(rail, interval);
    }
  }
  for (const width of [1280, 390, 360, 320]) {
    await page.setViewportSize({width, height:900});
    await open("/project/?project=hub&task=HUB-024");
    await visible('[data-branch-task="HUB-024"]');
    await fit();
    if (width <= 390) {
      const graphNodes = page.locator('#branch-plot button[data-branch-task]');
      assert.ok(await graphNodes.count() >= 3);
      await graphNodes.nth(1).evaluate(node => { node.disabled = true; });
      await graphNodes.first().focus();
      await page.keyboard.press('Tab');
      assert.equal(await graphNodes.nth(2).evaluate(node => node === document.activeElement), true);
      const box = await graphNodes.nth(2).evaluate(node => {
        const r = node.getBoundingClientRect(), p = node.closest('#branch-plot').getBoundingClientRect();
        return {top:r.top, bottom:r.bottom, plotTop:p.top, plotBottom:p.bottom,
          navBottom:document.querySelector('.hub-nav').getBoundingClientRect().bottom, viewport:innerHeight};
      });
      assert.ok(box.top >= box.plotTop-1 && box.top >= box.navBottom-1 && box.top < box.viewport, JSON.stringify(box));
      if (box.bottom-box.top <= Math.min(box.plotBottom-box.plotTop,box.viewport-box.navBottom))
        assert.ok(box.bottom <= Math.min(box.plotBottom,box.viewport)+1, JSON.stringify(box));
      await page.keyboard.press('Shift+Tab');
      assert.equal(await graphNodes.first().evaluate(node => node === document.activeElement), true);
      await graphNodes.last().focus();
      await page.keyboard.press('Tab');
      assert.equal(await graphNodes.last().evaluate(node => node === document.activeElement), false);
      await graphNodes.nth(1).evaluate(node => { node.disabled = false; });
      await graphNodes.first().focus();
      const panBefore = await page.locator('#branch-plot').evaluate(plot => {
        plot.scrollLeft = 35;
        window.dispatchEvent(new Event('resize'));
        return plot.scrollLeft;
      });
      assert.ok(panBefore > 0, 'fixture can pan');
      await page.waitForTimeout(100);
      assert.equal(await page.locator('#branch-plot').evaluate(plot => plot.scrollLeft), panBefore, 'reflow preserves intentional pan');
      await open('/project/?project=hub&task=HUB-024');
      await visible('[data-branch-task="HUB-024"]');
    }
    if (width === 320) {
      const controlsBox = await page.locator(".branch-scale-controls").boundingBox();
      const plotBox = await page.locator("#branch-plot").boundingBox();
      assert.ok(controlsBox && plotBox && controlsBox.y + controlsBox.height <= plotBox.y + 1, "zoom controls must not overlap the branch plot");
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
    await page.keyboard.press("Tab");
    const toggles = options().locator("details > summary");
    assert.equal(await toggles.count(), await options().locator("fieldset").count());
    await page.keyboard.press("Tab");
    for (const [index, key] of ["Enter", "Space"].entries()) {
      const toggle = toggles.nth(index);
      assert.equal(await toggle.evaluate(node => node === document.activeElement), true);
      await page.keyboard.press(key);
      assert.equal(await toggle.evaluate(node => node === document.activeElement), true);
      assert.equal(await toggle.evaluate(node => node.parentElement.open), false);
      assert.equal(await options().locator("fieldset").nth(index).locator("input:visible").count(), 0);
      await page.keyboard.press("Tab");
    }
    assert.equal(await toggles.nth(0).evaluate(node => node.parentElement.open), false);
    assert.equal(await toggles.nth(2).evaluate(node => node === document.activeElement), true);
    await pressChoice("activity", "active");
    await page.keyboard.press("Escape");
    assert.equal(await page.locator(":focus").getAttribute("id"), "filter-toggle");
    await openFilter();
    assert.equal(await choice("activity", "active").isChecked(), false);
    await pressChoice("activity", "active");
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
    const nav = page.locator("#nav a");
    assert.deepEqual(await nav.allInnerTexts(), [width === 1280 ? "概要（分岐図）" : "概要", "進捗", "PR・CI"]);
    assert.equal(await page.locator("#nav").getByRole("link", {name:"概要（分岐図）", exact:true}).count(), 1);
    const widths = await nav.evaluateAll(links => links.map(link => link.getBoundingClientRect().width));
    assert.ok(Math.max(...widths) - Math.min(...widths) <= 1);
    await nav.nth(1).press("Enter");
    await visible("#agent-map .task-progress-summary");
    const progress = page.locator('#agent-map [data-task-id="HUB-024"]');
    const summary = progress.locator(":scope > summary");
    const detailLink = progress.locator("..").getByRole("link", {name:"タスク詳細を開く: 進行パネル"});
    const noRun = page.locator('#agent-map [data-task-id="HUB-025"]');
    assert.equal(await noRun.getByRole("img", {name:"実行の記録はありません"}).isVisible(), true);
    await noRun.locator(":scope > summary").press("Space");
    await visible('#agent-map [data-task-id="HUB-025"] .agent-empty');
    assert.equal(await summary.locator(".github-project-mark").count(), 1);
    assert.equal(await summary.locator(".hub-task-title").count(), 1);
    assert.equal(await summary.getByRole("img", {name:/実行 2件/}).isVisible(), true);
    assert.deepEqual(await summary.locator("[data-trial-shape]").evaluateAll(nodes =>
      nodes.map(node => node.dataset.trialShape)), ["play", "pause"]);
    assert.doesNotMatch(await summary.textContent(), /実行 2件/);
    assert.equal(await progress.locator(".agent-entry").first().isVisible(), false);
    const titleLayout = () => detailLink.evaluate(link => {
      const summary = link.parentElement.querySelector(".task-progress-summary");
      const title = summary.querySelector(".hub-task-title");
      const id = title.querySelector(".hub-task-id");
      const target = link.getBoundingClientRect(), heading = title.getBoundingClientRect();
      const badge = id.getBoundingClientRect(), disclosure = summary.getBoundingClientRect();
      const chevron = summary.firstElementChild.getBoundingClientRect();
      const text = document.createRange();
      text.selectNodeContents(id);
      return {width:target.width, height:target.height, titleX:heading.x, titleOffset:heading.top - target.top,
        disclosureWidth:disclosure.width, disclosureHeight:disclosure.height,
        separated:(disclosure.right <= target.left || disclosure.top >= target.bottom) && chevron.right <= heading.left,
        headingSeparated:heading.right <= target.left || heading.top >= target.bottom,
        stacked:disclosure.top >= target.bottom,
        atEdge:target.right === link.parentElement.getBoundingClientRect().right,
        fits:badge.left >= heading.left && badge.right <= heading.right + 1 && id.scrollWidth <= id.clientWidth + 1,
        idLines:text.getClientRects().length};
    });
    const closedTitle = await titleLayout();
    assert.ok(closedTitle.width >= 44 && closedTitle.height >= 44 && closedTitle.disclosureWidth >= 44 &&
      closedTitle.disclosureHeight >= 44 && closedTitle.separated && closedTitle.headingSeparated && closedTitle.atEdge &&
      (closedTitle.stacked ? closedTitle.titleOffset >= closedTitle.height : closedTitle.titleOffset === 0) &&
      closedTitle.fits && closedTitle.idLines === 1, JSON.stringify(closedTitle));
    if (closedTitle.stacked) {
      await detailLink.focus();
      await page.keyboard.press("Tab");
      assert.equal(await summary.evaluate(node => node === document.activeElement), true);
      await page.keyboard.press("Shift+Tab");
      assert.equal(await detailLink.evaluate(node => node === document.activeElement), true);
    }
    const longId = "HUB-" + "0123456789".repeat(6);
    const longLayout = await summary.locator(".hub-task-id").evaluate((id, value) => {
      const previous = id.textContent;
      id.textContent = value;
      const box = id.getBoundingClientRect(), heading = id.parentElement.getBoundingClientRect();
      const range = document.createRange();
      range.selectNodeContents(id);
      const result = {text:id.textContent, fits:id.scrollWidth <= id.clientWidth + 1 &&
        id.scrollHeight <= id.clientHeight + 1 && box.left >= heading.left && box.right <= heading.right + 1 &&
        [...range.getClientRects()].every(rect => rect.left >= box.left - 1 && rect.right <= box.right + 1),
        pageFits:document.documentElement.scrollWidth <= document.documentElement.clientWidth + 1};
      id.textContent = previous;
      return result;
    }, longId);
    assert.deepEqual(longLayout, {text:longId, fits:true, pageFits:true});
    await summary.press("Enter");
    const openTitle = await titleLayout();
    assert.ok(openTitle.disclosureHeight >= 44 && openTitle.disclosureHeight <= closedTitle.disclosureHeight,
      JSON.stringify({closedTitle, openTitle}));
    assert.deepEqual({...openTitle, disclosureHeight:closedTitle.disclosureHeight}, closedTitle);
    assert.equal(await progress.locator(".agent-entry").count(), 2);
    await visible('#agent-map [data-task-id="HUB-024"] .task-progress-body .agent-checkpoints');
    const connector = progress.locator('.task-progress-body .agent-checkpoint-line[data-interval="underway"]').first();
    assertCheckpointRail(await connector.evaluate(readCheckpointRail), ["underway", 50]);
    const technical = progress.locator(".agent-entry details summary").first();
    const card = progress.locator(".agent-entry").first();
    const expanded = card.locator(".agent-expanded");
    const agentLayout = await technical.evaluate(node => {
      const identity = node.querySelector(".agent-identity").getBoundingClientRect();
      const chevron = node.querySelector("svg").getBoundingClientRect();
      const target = node.getBoundingClientRect();
      return {width:target.width, height:target.height, gap:chevron.left - identity.right,
        inset:target.right - chevron.right, rowOffset:Math.abs((chevron.top + chevron.bottom - identity.top - identity.bottom) / 2)};
    });
    assert.ok(agentLayout.width >= 44 && agentLayout.height >= 44 && agentLayout.gap >= 0 &&
      Math.abs(agentLayout.inset) <= 1 && agentLayout.rowOffset <= 1, JSON.stringify(agentLayout));
    await technical.focus();
    assert.equal(await technical.evaluate(node => node.matches(":focus-visible") &&
      getComputedStyle(node).outlineStyle !== "none"), true);
    assert.equal(await expanded.isVisible(), false);
    assert.equal(await card.locator(".agent-facts").isVisible(), true);
    assert.equal(await card.locator(".agent-checkpoints").isVisible(), true);
    const closedChevron = await technical.locator("svg").evaluate(node => getComputedStyle(node).rotate);
    await technical.press("Space");
    assert.equal(await technical.evaluate(node => node.parentElement.open), true);
    assert.equal(await expanded.isVisible(), true);
    assert.equal(await technical.locator("svg").evaluate(node => getComputedStyle(node).rotate), "90deg");
    await technical.press("Enter");
    assert.equal(await expanded.isVisible(), false);
    assert.equal(await technical.locator("svg").evaluate(node => getComputedStyle(node).rotate), closedChevron);
    assert.equal(await card.locator(".agent-facts").isVisible(), true);
    assert.equal(await card.locator(".agent-checkpoints").isVisible(), true);
    await technical.press("Space");
    const ci = progress.locator(".ci-disclosure");
    const ciSummary = ci.locator("summary");
    assert.match(await ciSummary.getAttribute("aria-label"), /PR #24.*CI検証中.*ジョブ完了 1\/5.*残り約\d+分.*CI の詳細/);
    assert.equal(await ci.locator(".ci-detail").isVisible(), false);
    assert.equal(await ci.locator(".ci-track > rect").evaluate(node => node.getBBox().width), 20);
    await ciSummary.press("Enter");
    assert.equal(await ci.locator(".ci-detail").isVisible(), true);
    assert.equal(await ci.locator("li").count(), 5);
    assert.match(await ci.locator("code").textContent(), /^[a-f0-9]{40}$/);
    assert.match(await ci.locator("time").first().textContent(), /JST$/);
    await assertCISpacing(ci);
    await fit();
    await page.goBack();
    await visible("#branch-view");
    assert.equal(await page.locator('[data-zoom="reset"]').textContent(), "125%");
    await page.goForward();
    await visible('#agent-map [data-task-id="HUB-024"] .task-progress-body .agent-checkpoints');
    assert.equal(await technical.evaluate(node => node.parentElement.open), true);
    assert.equal(await ci.locator(".ci-detail").isVisible(), true);
    await nav.nth(2).press("Enter");
    const historyCI = page.locator('#review-list [data-task-id="HUB-024"] .ci-disclosure');
    assert.equal(await historyCI.locator(".ci-track").isVisible(), true);
    assert.equal(await historyCI.locator(".ci-detail").isVisible(), false);
    const historySummary = historyCI.locator("summary");
    assert.match(await historySummary.getAttribute("aria-label"), /CI検証中.*CI の詳細/);
    await historySummary.press("Space");
    assert.equal(await historyCI.locator(".ci-detail").isVisible(), true);
    await assertCISpacing(historyCI);
    let checkedHistory = 0;
    for (const entry of await page.locator('#review-list .history-current .ci-disclosure').all()) {
      if (await entry.locator('.ci-detail li').count() === 0 || await entry.locator('.ci-detail code').count() === 0) continue;
      if (!await entry.evaluate(node => node.open)) await entry.locator('summary').press('Enter');
      await assertCISpacing(entry);
      checkedHistory++;
    }
    assert.ok(checkedHistory > 1);
    await fit();
  }
  await page.setViewportSize({width:1280, height:1800});
  await open('/project/?project=hub&task=HUB-024');
  const stablePlot = page.locator('#branch-plot');
  const stableNodes = stablePlot.locator('button[data-branch-task]');
  await stableNodes.first().waitFor();
  await stablePlot.evaluate(plot => plot.scrollIntoView({block:'center'}));
  await stableNodes.first().focus();
  const pageBefore = await page.evaluate(() => scrollY);
  await page.keyboard.press('Tab');
  assert.equal(await stableNodes.nth(1).evaluate(node => node === document.activeElement), true);
  assert.equal(await page.evaluate(() => scrollY), pageBefore, 'visible plot does not move page');

  await page.setViewportSize({width:1280, height:900});
  await open("/project/index.html?f=1&view=overview&mode=task&task=HUB-024&owner=fixture-person");
  await visible("#task-route-notice");
  assert.equal(await page.locator("#task-detail").isVisible(), false);
  await open("/project/index.html?f=1&view=progress&owner=fixture-person&repository=repo%3Aviewer%3Asim");
  await visible("#agent-map .task-progress-summary");
  assert.equal(await page.locator("#agent-map .task-progress-summary").count(), 1);
  await idText("#agent-map", "VIEW-013");
  assert.equal(await page.locator("#agent-map .github-project-mark").count(), 0);
  assert.equal(new URL(page.url()).searchParams.get("owner"), "fixture-person");
  const collapsed = page.locator("#agent-map .agent-task-group");
  const closedLink = page.locator(".agent-task-focus");
  await closedLink.focus();
  assert.equal(await closedLink.evaluate(node => node.matches(":focus-visible") &&
    getComputedStyle(node).outlineStyle !== "none"), true);
  await closedLink.locator("svg").click();
  await visible("#task-detail");
  assert.equal(await page.locator("#full-path .neighbor").filter({hasText:"条件外"}).count(), 2);
  assert.equal(await page.locator("#full-path button.neighbor").count(), 0);
  await page.locator("#task-back").press("Enter");
  assert.equal(await collapsed.evaluate(node => node.open), false);
  assert.equal(await closedLink.evaluate(node => node === document.activeElement), true);

  await open("/project/index.html?f=1&view=progress&model=GPT-6.2+sol&role=テスト");
  await visible("#no-filter-results");
  assert.equal(await page.locator(".agent-entry").count(), 0);
  await open("/project/index.html?f=1&view=progress&owner=fixture-org");
  await openFilter();
  for (const [field, value] of [["model", "GPT-6.2 sol"], ["role", "実装"], ["location", "LLM-01"],
    ["connection", "connected"], ["freshness", "fresh"], ["run", "active"], ["ci", "running"]]) {
    await pressChoice(field, value);
  }
  await page.locator("#filter-apply").press("Enter");
  const filtered = page.locator('#agent-map [data-task-id="HUB-024"]');
  await filtered.locator(":scope > summary").press("Enter");
  assert.equal(await page.locator("#agent-map .agent-task-group").count(), 1);
  assert.equal(await filtered.locator(".agent-entry").count(), 1);
  assert.deepEqual(await filtered.locator(".ci-evidence [data-ci]").first().getAttribute("data-ci"), "running");
  const filteredURL = page.url();
  const filteredLink = filtered.locator("..").locator(".agent-task-focus");
  await filteredLink.press("Enter");
  await visible("#task-detail");
  assert.equal(await page.locator("#full-path .run-detail").count(), 2);
  assert.equal(new URL(page.url()).searchParams.get("role"), null);
  assert.equal(new URL(page.url()).searchParams.get("owner"), "fixture-org");
  await page.locator("#task-back").press("Enter");
  assert.equal(page.url(), filteredURL);
  assert.equal(await filteredLink.evaluate(node => document.activeElement === node), true);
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
  assert.equal(await page.locator("#work-results .work-action").count(), 0);
  await page.locator("#work-results .work-task-link").press("Enter");
  await visible("#task-detail");
  await page.locator("#task-back").press("Enter");
  await visible("#work-results .work-task-link");
  assert.equal(new URL(page.url()).searchParams.get("decision"), "handoff");

  await open("/project/work.html?f=1&view=projects");
  await visible("#work-results .work-project-link");
  assert.equal(await page.locator("#work-results .github-project-mark").count(), 1);
  assert.equal(await page.locator("#work-results .work-project-link").count(), 2);
  await open("/project/");
  await page.locator("#settings-toggle").press("Enter");
  await visible("#settings-management");
  await page.locator("#settings-management").press("Enter");
  await visible(".management-card");
  const cards = page.locator(".management-card");
  const expiredCard = cards.and(page.locator('[data-device="fixture-expired"]'));
  assert.equal(await cards.count(), 3);
  assert.equal(await expiredCard.locator(".management-registration").innerText(), "証明書の期限切れ");
  assert.equal(await page.locator("#agent-map").count(), 0);
  await openFilter();
  await options().getByText("端末登録（保存記録）", {exact:true}).waitFor();
  await pressChoice("registration", "certificate-expired");
  await page.locator("#filter-apply").press("Enter");
  await page.locator("#management-status").filter({hasText:/^端末 1 台/}).waitFor();
  assert.deepEqual(await cards.evaluateAll(nodes => nodes.map(node => node.dataset.device)), ["fixture-expired"]);
  await open("/management#project=");
  await page.locator("#management-status").filter({hasText:/^端末 3 台/}).waitFor();
  assert.equal(await page.locator(".management-work li").count(), 0);
  await openFilter();
  await page.locator("#filter-reset").press("Enter");
  await pressChoice("registration", "active");
  await page.locator("#filter-apply").press("Enter");
  const activeCard = cards.and(page.locator('[data-device="fixture-a"]'));
  const workRecord = activeCard.locator(".management-work li");
  await workRecord.waitFor({state:"attached"});
  assert.deepEqual(await cards.evaluateAll(nodes => nodes.map(node => node.dataset.device)), ["fixture-a"]);
  assert.equal(await activeCard.locator(".management-registration").innerText(), "承認済み");
  assert.equal(await workRecord.isVisible(), false);
  await activeCard.locator(".management-details summary").press("Enter");
  await workRecord.waitFor({state:"visible"});
  await page.setViewportSize({width:320, height:900});
  for (const [path, target] of [
    ["/project/index.html?f=1&view=progress", ".task-progress-summary"],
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
    if (path === "/management") {
      const first = cards.and(page.locator('[data-device="fixture-a"]'));
      const metric = first.locator('.management-metric').first();
      assert.equal(await metric.locator('.management-meter').getAttribute('data-state'), 'unknown');
      assert.equal(await metric.locator('dd span').last().innerText(), '未計測');
      const sizes = await metric.evaluate(node => ({
        row:node.getBoundingClientRect().width, track:node.querySelector('.management-meter').getBoundingClientRect().width,
        wrapping:getComputedStyle(node.querySelector('dd span:last-child')).whiteSpace,
      }));
      assert.ok(sizes.track > sizes.row * .95 && sizes.wrapping === 'nowrap', JSON.stringify(sizes));
      const badge = expiredCard.locator('.management-registration');
      assert.equal(await badge.getAttribute('data-state'), 'certificate-expired');
      assert.equal(await badge.locator('svg').count(), 1);
      assert.notEqual(await badge.evaluate(node => getComputedStyle(node).color),
        await first.locator('.management-registration').evaluate(node => getComputedStyle(node).color));
      const summary = expiredCard.locator(".management-details summary");
      await summary.getByText("証明書の説明", {exact:false}).click();
      await expiredCard.getByText("保存スナップショットに記録された証明書の期限が切れています。現在のオンライン状態やプロバイダーの認証状態は確認していません。",
        {exact:true}).waitFor();
      await summary.press("Enter");
    }
    await openFilter();
    assert.equal(await page.locator(":focus").getAttribute("id"), "filter-close");
    assert.ok(await options().evaluate(node => node.scrollWidth <= node.clientWidth + 1));
    await page.keyboard.press("Escape");
  }
  assert.deepEqual(errors, []);
  console.log("Edge: 1280 and 390 CSS px / 100%, 360 and 320 CSS px / 200%; graph, progress, PR/CI, search, Attention, Projects, management and task details");
} catch (error) {
  console.error("Edge URL:", page.url(), "browser errors:", JSON.stringify(errors));
  throw error;
} finally {
  await context.close();
}
