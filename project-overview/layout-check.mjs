import {demoFrame, tasks} from "./demo.mjs";
import {demoCatalog as catalog} from "./application/demo-catalog.mjs";
import {readTask} from "./application/progress.mjs";
import {taskDetailHTML} from "./views.mjs";
import {taskProgressHTML} from "./ui/task-progress.mjs";
import {taskLabelHTML} from "./ui/task-label.mjs";
import {updatePanel} from "./ui/panel.mjs";

const output = document.getElementById("result");
const failures = [];
const measurements = [];
const record = (ok, message) => { if (!ok) failures.push(message); };
const rect = el => {
  const { x, y, width, height } = el.getBoundingClientRect();
  return { x, y, width, height };
};
const near = (a, b) => Math.abs(a - b) <= 1;
const sameSize = (boxes, label) => boxes.slice(1).forEach(box =>
  record(near(box.width, boxes[0].width) && near(box.height, boxes[0].height), `${label} changed size`));
const noOverlap = (boxes, label) => boxes.forEach((a, i) => boxes.slice(i + 1).forEach(b => {
  const x = Math.min(a.x + a.width, b.x + b.width) - Math.max(a.x, b.x);
  const y = Math.min(a.y + a.height, b.y + b.height) - Math.max(a.y, b.y);
  record(x <= 1 || y <= 1, `${label} overlap`);
}));
const paint = win => new Promise(resolve => win.requestAnimationFrame(() => win.requestAnimationFrame(resolve)));
const longTitle = "A long task title retained in selected details and accessibility text. ".repeat(7);

async function waitForProgress(doc) {
  const end = performance.now() + 5_000;
  while (!doc.querySelector('#agent-map [data-task-id="HUB-024"]')) {
    if (performance.now() >= end) throw new Error("Progress source did not load");
    await new Promise(resolve => setTimeout(resolve, 25));
  }
}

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
    doc.documentElement.style.scrollbarWidth = "none";
    doc.documentElement.style.fontSize = `${16 * scale / 100}px`;
    await waitForProgress(doc);
    await paint(win);
    const viewport = doc.documentElement.clientWidth;
    record(viewport === width, `${width}px viewport mismatch`);
    const base = demoFrame(0), tick = demoFrame(60), liveTask = catalog.byId.get("HUB-024");
    const map = one("#agent-map");
    const nav = all("#nav a").map(rect);
    sameSize(nav, "navigation");
    noOverlap(nav, "navigation");
    const groups = all(".agent-task-group");
    const summaries = all(".task-progress-summary");
    record(groups.length >= 2 && groups.every(group => !group.open), "task disclosures are initially collapsed");
    for (const group of groups) {
      const task = catalog.byId.get(group.dataset.taskId);
      record(group.querySelector("summary").textContent.includes(task.title), "task title is present");
    }
    noOverlap(summaries.map(rect), "task summaries");
    const selectedGroup = one('[data-task-id="HUB-024"]');
    selectedGroup.querySelector("summary").click();
    const toggle = selectedGroup.querySelector(".agent-entry details summary");
    toggle.click();
    toggle.focus();
    const focusKey = toggle.dataset.focusKey;
    const before = selectedGroup.querySelectorAll(".agent-entry").length;
    const longTask = {...liveTask, title:longTitle};
    const longModel = "ModelWithAnUnbrokenName".repeat(8);
    const hubTasks = tasks.filter(task => task.projectId === "hub")
      .map(task => task.id === longTask.id ? longTask : task);
    const links = new Map(groups.map(group => [group.dataset.taskId, group.parentElement.querySelector(".agent-task-focus").href]));
    updatePanel(map, taskProgressHTML(hubTasks, {
      now:tick.now, renderTaskLabel:task => taskLabelHTML(task, catalog),
      runsForTask:task => readTask(tick, task).activity.runs.map(run => ({
        run, evidence:task === longTask ? {...tick.agentCardEvidence.get(run.runKey), model:longModel} :
          tick.agentCardEvidence.get(run.runKey),
      })),
      taskDetailHref:task => links.get(task.id),
    }));
    await paint(win);
    const refreshed = one('[data-task-id="HUB-024"]');
    const cards = [...refreshed.querySelectorAll(".agent-entry")].map(rect);
    record(cards.length > before && cards.every(box => box.width > 0), "demo tick reveals an added visible attempt");
    sameSize(cards.map(box => ({width:box.width, height:0})), "attempt card widths");
    noOverlap(cards, "attempt cards");
    record(refreshed.open && doc.activeElement?.dataset.focusKey === focusKey && doc.activeElement.closest("details").open,
      "refresh preserved both disclosures and keyboard focus");
    record(refreshed.querySelector(".hub-task-title").textContent.includes(longTitle), "long title is present");
    const id = refreshed.querySelector(".hub-task-id");
    record(id.textContent === longTask.id && id.scrollWidth <= id.clientWidth + 1, "complete task ID is visible");
    const identity = refreshed.querySelector(".agent-identity");
    record(identity.textContent.includes(longModel) && identity.scrollWidth <= identity.clientWidth + 1,
      "long agent identity wraps without overflow");
    record(map.scrollWidth <= map.clientWidth + 1 && doc.documentElement.scrollWidth <= viewport + 1, "progress fits viewport");
    for (const target of all(".task-progress-summary, .agent-task-focus, .agent-disclosure, #nav a")) {
      if (!target.getClientRects().length) continue;
      const box = rect(target);
      record(box.width >= 44 && box.height >= 44, "progress target under 44px");
    }
    refreshed.parentElement.querySelector(".agent-task-focus").click();
    await paint(win);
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
      fullPath.innerHTML = taskDetailHTML(longTask, base, longCatalog);
      selectedTitle.textContent = longTask.title;
      await paint(win);
      record(rect(selectedTitle).height > shortTitleHeight && selectedTitle.scrollWidth <= selectedTitle.clientWidth + 1,
        `${width}/${scale} long detail did not wrap into readable content`);
      record(fullPath.scrollWidth <= fullPath.clientWidth + 1, `${width}/${scale} details overflow horizontally`);
      record(doc.documentElement.scrollWidth <= viewport + 1, `${width}/${scale} detail page overflows horizontally`);
    }
    one('#nav [data-page="history"]').click();
    await paint(win);
    const history = all(".history-row").map(rect);
    record(history.length > 0, "PR history rows are visible");
    noOverlap(history, "PR history rows");
    record(doc.documentElement.scrollWidth <= viewport + 1, "PR history fits viewport");
    measurements.push({width, textPercent:scale, navigation:nav, attemptCards:cards, historyRows:history});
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
    await waitForProgress(doc);
    const group = doc.querySelector('#agent-map [data-task-id="HUB-024"]');
    group.open = true;
    group.parentElement.querySelector(".agent-task-focus").click();
    await paint(iframe.contentWindow);
    const detail = doc.querySelector("#full-path");
    const rows = [...detail.querySelectorAll(".neighbor")];
    record(rows.length > 0 && rect(detail).width > 0, "960px task detail is empty or hidden");
    for (const row of rows) {
      const slots = [".hub-task-scope", ".node-line", ".hub-task-title", ".provenance"];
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
