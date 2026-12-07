import { demoFrame, edges, projects, tasks } from "./demo.mjs";
import { activity } from "./model.mjs";
import { agentMapHTML, taskDetailHTML, rowHTML, rowLabel } from "./views.mjs";
import { updatePanel } from "./ui/panel.mjs";

const output = document.getElementById("result");
const failures = [];
const measurements = [];
const record = (ok, message) => { if (!ok) failures.push(message); };
const rect = el => {
  const { x, y, width, height } = el.getBoundingClientRect();
  return { x, y, width, height };
};
const near = (a, b) => Math.abs(a - b) <= 1;
const sameBox = (a, b) => ["x", "y", "width", "height"].every(key => near(a[key], b[key]));
const sameSize = (boxes, label) => boxes.slice(1).forEach(box =>
  record(near(box.width, boxes[0].width) && near(box.height, boxes[0].height), `${label} changed size`));
const noOverlap = (boxes, label) => boxes.forEach((a, i) => boxes.slice(i + 1).forEach(b => {
  const x = Math.min(a.x + a.width, b.x + b.width) - Math.max(a.x, b.x);
  const y = Math.min(a.y + a.height, b.y + b.height) - Math.max(a.y, b.y);
  record(x <= 1 || y <= 1, `${label} overlap`);
}));
const paint = win => new Promise(resolve => win.requestAnimationFrame(() => win.requestAnimationFrame(resolve)));
const slots = button => Object.fromEntries([".row-topline", ".row-title", ".row-facts", ".ci-slot", ".run-slot"]
  .map(selector => [selector, [...button.querySelectorAll(selector)].map(rect)]));
function sameSlots(groups, label) {
  for (const selector of Object.keys(groups[0])) {
    sameSize(groups.flatMap(group => group[selector]), `${label} ${selector}`);
  }
}
function fixtureFrame(task, now, count, stale = false) {
  const runnerIds = ["llm-01", "ws-01"];
  const runs = [], heartbeats = [], connections = [];
  for (let i = 0; i < count; i++) {
    const runnerId = runnerIds[i], runId = `layout-${task.id}-${i}`;
    runs.push({ taskId: task.id, runId, runnerId, startedAt: now - 2_000 });
    heartbeats.push({ id: `${runId}-pulse`, taskId: task.id, runId, runnerId,
      status: "active", phase: `phase ${i + 1}`, observedAt: now - 1_000 });
    connections.push({ id: `${runId}-connection`, runnerId,
      status: stale ? "disconnected" : "connected", observedAt: stale ? now - 500 : now - 2_000 });
  }
  return { now, state: { now, plans: [], harness: { runs, heartbeats, connections },
    githubReviews: [], githubActions: [{ id: `layout-${task.id}-ci`, taskId: task.id,
      repositoryId: task.repositoryId, pr: "#4242", status: stale ? "queued" : "running", observedAt: now - 500 }] } };
}
const catalog = { edges, byId: new Map(tasks.map(task => [task.id, task])),
  projectsById: new Map(projects.map(project => [project.id, project])) };
const longTitle = "A long task title retained in selected details and accessibility text. ".repeat(7);

async function runCase(width, scale) {
  const iframe = document.createElement("iframe");
  iframe.title = `Project Overview ${width}px`;
  iframe.style.cssText = `border:0;height:900px;width:${width}px;vertical-align:top`;
  const loaded = new Promise((resolve, reject) => {
    iframe.addEventListener("load", resolve, { once: true });
    iframe.addEventListener("error", reject, { once: true });
  });
  iframe.src = "./index.html?view=progress";
  document.body.append(iframe);
  try {
    await loaded;
    const doc = iframe.contentDocument, win = iframe.contentWindow;
    const one = selector => doc.querySelector(selector);
    const all = selector => [...doc.querySelectorAll(selector)];
    const taskRows = all("#task-list .editorial-row");
    doc.documentElement.style.scrollbarWidth = "none";
    doc.documentElement.style.fontSize = `${16 * scale / 100}px`;
    await paint(win);
    const viewport = doc.documentElement.clientWidth;
    record(viewport === width, `${width}px viewport mismatch`);
    record(taskRows.length >= 2 && all("#summary .metric").length === 5, `${width}px app hooks missing`);
    one("#clock-toggle")?.click();

    const base = demoFrame(0), tick = demoFrame(60), liveTask = tasks.find(task => task.id === "HUB-024");
    const beforeTick = activity(base.state, liveTask, base.now).runs.length;
    const afterTick = activity(tick.state, liveTask, tick.now).runs.length;
    record(afterTick > beforeTick, `${width}px deterministic demo tick did not add a run`);

      const summary = one("#summary").closest("details");
      record(!summary.open && Boolean(taskRows.at(-1).compareDocumentPosition(summary) & Node.DOCUMENT_POSITION_FOLLOWING),
        `${width}/${scale} task rows should precede collapsed counts`);
      summary.open = true;
      const metrics = all("#summary .metric").map(rect), nav = all('#nav a[data-page]').map(rect);
      record(metrics.every(box => box.height > 0 && box.width > 0), `${width}/${scale} expanded counts are hidden`);
      summary.open = false;
      const rows = all("#task-list .editorial-row").map(rect);
      sameSize(metrics, `${width}/${scale} metrics`); noOverlap(metrics, `${width}/${scale} metrics`);
      sameSize(nav, `${width}/${scale} navigation`); noOverlap(nav, `${width}/${scale} navigation`);
      sameSize(rows, `${width}/${scale} task rows`); noOverlap(rows, `${width}/${scale} task rows`);
      noOverlap(all(".identity, .project-control").map(rect), `${width}/${scale} header controls`);
      sameSize(all(".editorial-row .status").map(rect), `${width}/${scale} status pills`);
      for (const row of all("#task-list .editorial-row")) {
        const task = tasks.find(item => item.id === row.dataset.task);
        if (task) record((row.getAttribute("aria-label") || row.getAttribute("title") || row.textContent).includes(task.title),
          `${width}/${scale} accessible task name lost its full title`);
      }
      record(doc.documentElement.scrollWidth <= viewport + 1, `${width}/${scale} horizontal page overflow`);

      const detailRow = all("#task-list .editorial-row").find(row => row.dataset.task === "HUB-024") || taskRows[0];
      detailRow?.click(); await paint(win);
      const fullPath = one("#full-path"), selected = one("#full-path .selected-node");
      const selectedTitle = one("#page-name");
      record(one("#task-detail")?.hidden === false && selected && selectedTitle.textContent.includes(liveTask.title),
        `${width}/${scale} selected detail is missing its full title`);
      record(fullPath?.getAttribute("role") === "region" && (fullPath?.tabIndex ?? -1) >= 0,
        `${width}/${scale} detail region is not keyboard accessible`);
      record(Boolean(fullPath?.getAttribute("aria-label") || fullPath?.getAttribute("aria-labelledby")),
        `${width}/${scale} detail region has no accessible name`);
      const neighborBoxes = all("#full-path .neighbor").map(rect);
      noOverlap(neighborBoxes, `${width}/${scale} detail nodes`);
      for (const target of all("#full-path [data-focus-task]")) {
        const box = rect(target);
        record(box.height >= 44 && box.width >= 44, `${width}/${scale} graph target under 44px`);
      }
      const shortTitleHeight = selectedTitle ? rect(selectedTitle).height : 0;
      if (fullPath && liveTask) {
        const detailStyle = win.getComputedStyle(fullPath);
        record(detailStyle.overflowY === "visible",
          `${width}/${scale} detail content should use document scrolling`);
        const longTask = { ...liveTask, title: longTitle };
        const longCatalog = { ...catalog, byId: new Map(catalog.byId).set(longTask.id, longTask) };
        fullPath.innerHTML = taskDetailHTML(longTask, fixtureFrame(longTask, base.now, 1), longCatalog);
        selectedTitle.textContent = longTask.code + " " + longTask.title;
        await paint(win);
        record(rect(selectedTitle).height > shortTitleHeight && selectedTitle.scrollHeight <= selectedTitle.clientHeight + 1,
          `${width}/${scale} long detail did not wrap into readable content`);
        record(fullPath.scrollWidth <= fullPath.clientWidth + 1, `${width}/${scale} details overflow horizontally`);
        record(doc.documentElement.scrollWidth <= viewport + 1, `${width}/${scale} detail page overflows horizontally`);
      }
      one('#nav [data-page="agents"]').click(); await paint(win);
      const map = one("#agent-map");
      const mapRows = all("#agent-map .agent-row").map(rect);
      record(mapRows.length >= 3, `${width}/${scale} agent rows missing`);
      record(mapRows.every(row => near(row.width, mapRows[0].width)), `${width}/${scale} agent card widths differ`);
      noOverlap(mapRows, `${width}/${scale} agent cards`);
      const disclosure = map.querySelector("details");
      const toggle = disclosure.querySelector("summary");
      const focusKey = toggle.dataset.focusKey;
      const closedCard = rect(toggle);
      toggle.click(); toggle.focus();
      sameSize([closedCard, rect(toggle)], `${width}/${scale} expanded agent touch target`);
      const hubTasks = tasks.filter(task => task.projectId === "hub");
      updatePanel(map, agentMapHTML(hubTasks, tick, catalog));
      const refreshed = doc.activeElement;
      record(refreshed?.dataset.focusKey === focusKey && refreshed.closest("details")?.open,
        `${width}/${scale} refresh lost open agent or keyboard focus`);
      record(map.scrollWidth <= map.clientWidth + 1 && doc.documentElement.scrollWidth <= viewport + 1,
        `${width}/${scale} expanded agent map overflows`);
      map.querySelector('[data-focus-task="HUB-024"]')?.click(); await paint(win);
      record(doc.activeElement === one("#page-name") && one("#task-code").textContent === "HUB-024",
        `${width}/${scale} map focus route failed`);
      one('#full-path [data-focus-task="HUB-025"]')?.click(); await paint(win);
      record(one("#task-code").textContent === "HUB-025" && doc.activeElement === one("#page-name"),
        `${width}/${scale} successor focus route failed`);
      record(Boolean(one('#full-path [data-focus-task="HUB-026"]')), `${width}/${scale} missing second leg of join`);
      const tab = one('#nav [data-page="progress"]'); tab?.click(); await paint(win);
      one('#secondary-nav [data-page="history"]')?.click(); await paint(win);
      const history = all(".history-row").map(rect);
      record(history.length > 0, `${width}/${scale} PR history rows missing`);
      sameSize(history, `${width}/${scale} PR rows`); noOverlap(history, `${width}/${scale} PR rows`);
      record(doc.documentElement.scrollWidth <= viewport + 1, `${width}/${scale} history page overflows horizontally`);
      one('#nav [data-page="progress"]')?.click(); await paint(win);

      const first = all("#task-list .editorial-row")[0], second = all("#task-list .editorial-row")[1];
      const firstTask = tasks.find(task => task.id === first?.dataset.task) || tasks[0];
      const secondTask = tasks.find(task => task.id === second?.dataset.task) || tasks[1];
      const short = { ...firstTask, title: "Short title" }, long = { ...secondTask, title: longTitle };
      const activeOne = fixtureFrame(short, base.now, 1), activeTwo = fixtureFrame(short, base.now, 2);
      const staleOne = fixtureFrame(short, base.now, 1, true);
      const render = (button, task, frame) => {
        button.innerHTML = rowHTML(task, frame, "project-overview", catalog.projectsById.get(task.projectId));
        button.setAttribute("aria-label", rowLabel(task, frame, catalog));
      };
      render(first, short, activeOne); render(second, long, fixtureFrame(long, base.now, 1)); first.focus(); await paint(win);
      const shortBox = rect(first), longBox = rect(second), shortSlots = slots(first);
      const longSlots = slots(second), activeStatus = rect(first.querySelector(".status"));
      record(near(shortBox.width, longBox.width) && near(shortBox.height, longBox.height),
        `${width}/${scale} short and long task frames differ`);
      sameSlots([shortSlots, longSlots], `${width}/${scale} short and long row slots`);
      noOverlap([rect(first.querySelector(".row-topline")), rect(first.querySelector(".row-title")),
        rect(first.querySelector(".row-facts")), rect(first.querySelector(".ci-slot"))], `${width}/${scale} row slots`);
      noOverlap(shortSlots[".run-slot"], `${width}/${scale} run slots`);
      record(second.querySelector(".row-title")?.textContent === longTitle, `${width}/${scale} long row title was truncated in the DOM`);
      record((second.getAttribute("aria-label") || "").includes(longTitle), `${width}/${scale} long row label was not updated`);
      render(first, short, activeTwo); await paint(win);
      const twoBox = rect(first), twoSlots = slots(first), twoStatus = rect(first.querySelector(".status"));
      render(first, short, staleOne); await paint(win);
      const staleBox = rect(first), staleSlots = slots(first), staleStatus = rect(first.querySelector(".status"));
      record(sameBox(shortBox, twoBox) && sameBox(shortBox, staleBox), `${width}/${scale} task frame changed with run/status`);
      sameSlots([shortSlots, twoSlots, staleSlots], `${width}/${scale} row slots`);
      sameSize([activeStatus, twoStatus, staleStatus], `${width}/${scale} status state`);
      noOverlap(twoSlots[".run-slot"], `${width}/${scale} updated run slots`);
      record(shortSlots[".run-slot"].length === 2 && twoSlots[".run-slot"].length === 2 &&
        staleSlots[".run-slot"].length === 2, `${width}/${scale} fixed run slots missing`);
      record(activity(activeOne.state, short, base.now).kind === "active" &&
        activity(activeTwo.state, short, base.now).runs.length === 2 &&
        activity(staleOne.state, short, base.now).kind === "stale", `${width}/${scale} controlled model states are invalid`);
      record(doc.activeElement === first, `${width}/${scale} update moved keyboard focus`);
      const targets = [...all('#nav a[data-page]'), ...all("#task-list .editorial-row"), one("#project"), one("#clock-toggle")]
        .filter(el => el && !el.hidden && el.getClientRects().length).map(rect);
      targets.forEach(box => record(box.width >= 44 && box.height >= 44, `${width}/${scale} action target under 44px`));
      record(doc.documentElement.scrollWidth <= viewport + 1, `${width}/${scale} updated rows overflow horizontally`);
      measurements.push({ width, textPercent: scale, metrics, navigation: nav, taskRows: rows,
        shortTitle: shortBox, longTitle: longBox, oneRunner: shortBox, twoRunners: twoBox, stale: staleBox,
        historyRows: history, agentRows: mapRows, demoTick: { before: beforeTick, after: afterTick }, focusPreserved: doc.activeElement === first });
  } catch (error) {
    failures.push(`${width}/${scale}: ${error?.stack || error}`);
  } finally {
    iframe.remove();
  }
}

async function checkDesktopDetail() {
  const iframe = document.createElement("iframe");
  iframe.style.cssText = "border:0;width:960px;height:800px";
  const loaded = new Promise(resolve => iframe.addEventListener("load", resolve, {once:true}));
  iframe.src = "./index.html?view=progress";
  document.body.append(iframe);
  try {
    await loaded;
    await paint(iframe.contentWindow);
    const doc = iframe.contentDocument;
    doc.querySelector('#task-list [data-task="HUB-024"]').click();
    await paint(iframe.contentWindow);
    const detail = doc.querySelector("#full-path");
    const rows = [...detail.querySelectorAll(".neighbor")];
    record(rows.length > 0 && rect(detail).width > 0, "960px task detail is empty or hidden");
    for (const row of rows) {
      const slots = [".node-code", ".certainty-state", ".edge-state", ":scope > strong", ".provenance"];
      noOverlap(slots.map(selector => rect(row.querySelector(selector))), "960px neighbor fields");
    }
  } catch (error) {
    failures.push("960px task detail: " + error);
  } finally {
    iframe.remove();
  }
}

for (const width of [320, 390]) for (const scale of [100, 200]) await runCase(width, scale);
await checkDesktopDetail();
output.dataset.outcome = failures.length ? "FAIL" : "PASS";
output.textContent = JSON.stringify({ outcome: output.dataset.outcome,
  source: "project-overview/index.html, demo.mjs, model.mjs, views.mjs",
  toleranceCssPixels: 1, minimumActionTargetCssPixels: 44, measurements, failures }, null, 2);
