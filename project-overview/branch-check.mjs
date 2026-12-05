import {demoFrame, edges, repositories, tasks} from "./demo.mjs";
import {prepareFrame, readTask} from "./application/progress.mjs";

const output = document.getElementById("result");
const failures = [];
const measurements = [];
const taskById = new Map(tasks.map(task => [task.id, task]));
const repositoryById = new Map(repositories.map(repository => [repository.id, repository]));
const paint = win => new Promise(resolve => win.requestAnimationFrame(() => win.requestAnimationFrame(resolve)));
const record = (ok, message, target = failures) => { if (!ok) target.push(message); };
const rect = element => {
  const {x, y, width, height, top, right, bottom, left} = element.getBoundingClientRect();
  return {x, y, width, height, top, right, bottom, left};
};
const visible = element => Boolean(element && !element.hidden && element.getClientRects().length);
const nodeSelector = id => `#branch-plot button[data-branch-task="${CSS.escape(id)}"]`;
const currentTask = doc => new URL(doc.URL).searchParams.get("task");
const mapNodes = doc => [...doc.querySelectorAll("#branch-plot button[data-branch-task]")];
const selectedNode = (doc, id) => doc.querySelector(nodeSelector(id));
const normalizedText = element => (element?.innerText || element?.textContent || "").replace(/\s+/g, " ").trim();

async function waitFor(test, label, timeoutMs = 5_000) {
  const deadline = performance.now() + timeoutMs;
  while (performance.now() < deadline) {
    try { if (test()) return; } catch { /* a document navigation can replace the frame */ }
    await new Promise(resolve => setTimeout(resolve, 25));
  }
  throw new Error(`Timed out waiting for ${label}`);
}

function externalResources(win) {
  return win.performance.getEntriesByType("resource").map(entry => entry.name).filter(name => {
    if (name.startsWith("data:")) return false;
    try { return new URL(name, win.location.href).origin !== win.location.origin; }
    catch { return true; }
  });
}

function findScrollViewport(plot, node, win) {
  for (let element = node.parentElement; element; element = element.parentElement) {
    const style = win.getComputedStyle(element);
    if ((style.overflowX === "auto" || style.overflowX === "scroll") && element.clientWidth > 0) return element;
    if (element === plot) break;
  }
  return plot;
}

function fullyVisibleWithin(node, viewport, tolerance = 1) {
  const box = rect(node), view = rect(viewport);
  return box.left >= view.left - tolerance && box.right <= view.right + tolerance &&
    box.top >= view.top - tolerance && box.bottom <= view.bottom + tolerance;
}

function svgPoint(path, distance, win) {
  const local = path.getPointAtLength(distance);
  const matrix = path.getScreenCTM();
  if (!matrix) return null;
  return new win.DOMPoint(local.x, local.y).matrixTransform(matrix);
}

function endpointAtPort(point, element, side) {
  if (!point || !element) return false;
  const box = rect(element);
  const portX = side === "right" ? box.right : box.left;
  return Math.abs(point.x - portX) <= 2 && point.y >= box.top - 2 && point.y <= box.bottom + 2;
}

function markedSelected(button) {
  return button?.getAttribute("aria-pressed") === "true" ||
    button?.getAttribute("aria-selected") === "true" ||
    button?.getAttribute("aria-current") === "true" ||
    button?.classList.contains("selected") || button?.classList.contains("is-selected");
}

function setSelect(doc, win, selector, value) {
  const control = doc.querySelector(selector);
  if (!control) return false;
  control.value = value;
  control.dispatchEvent(new win.Event("change", {bubbles: true}));
  return true;
}

async function selectFromVisibleList(doc, win, id, localFailures, label) {
  if (doc.querySelector("#list-view")?.hidden) {
    doc.querySelector('#nav [data-page="progress"]')?.click();
    await paint(win);
  }
  const row = doc.querySelector(`#task-list [data-task="${CSS.escape(id)}"]`);
  reportCheck(localFailures, Boolean(row && visible(row)), `${label}: visible task-list row ${id} is missing`);
  if (!row) return false;
  row.click();
  await paint(win);
  return currentTask(doc) === id;
}

function checkUniqueGraph(doc, label, localFailures) {
  const ids = mapNodes(doc).map(node => node.dataset.branchTask);
  reportCheck(localFailures, new Set(ids).size === ids.length, `${label}: duplicate task nodes accumulated`);
  const pairs = [...doc.querySelectorAll("#branch-plot svg path[data-from][data-to]")]
    .map(path => `${path.dataset.from}\u0000${path.dataset.to}`);
  reportCheck(localFailures, new Set(pairs).size === pairs.length, `${label}: duplicate SVG dependency paths accumulated`);
}

function reportCheck(target, ok, message) {
  record(ok, message, target);
}

function checkIdentityCard(doc, node, task, label, localFailures) {
  const repository = repositoryById.get(task.repositoryId)?.name || task.repositoryId || "リポジトリ不明";
  const displayCode = task.code || task.id;
  const visibleIdentity = `${repository} / ${displayCode}`;
  const accessibleIdentity = displayCode === task.id
    ? visibleIdentity
    : `${visibleIdentity}（タスクID ${task.id}）`;
  const repositoryLine = node.querySelector(".branch-node-repo");
  const identity = node.querySelector(".branch-node-code");
  const title = node.querySelector(".branch-node-title");
  const accessible = node.getAttribute("aria-label") || "";
  reportCheck(localFailures, normalizedText(repositoryLine) === repository &&
    normalizedText(identity) === displayCode,
    `${label}: ${task.id} does not show its repository and task code`);
  reportCheck(localFailures, node.title.startsWith(`${accessibleIdentity}。`) &&
    accessible.includes(accessibleIdentity) && accessible.includes(task.id),
    `${label}: ${task.id} has no full canonical accessible identity`);
  reportCheck(localFailures, Boolean(title?.textContent.includes(task.title) && accessible.includes(task.title)),
    `${label}: ${task.id} task title is missing from visible or accessible card text`);

  const identityBox = identity ? rect(identity) : null;
  const cardBox = rect(node);
  const range = doc.createRange();
  if (identity) range.selectNodeContents(identity);
  const textRects = identity ? [...range.getClientRects()] : [];
  const visibleLinesFit = Boolean(identityBox && textRects.length && textRects.every(line =>
    line.left >= identityBox.left - 1 && line.right <= identityBox.right + 1 &&
    line.top >= identityBox.top - 1 && line.bottom <= identityBox.bottom + 1 &&
    line.left >= cardBox.left - 1 && line.right <= cardBox.right + 1 &&
    line.top >= cardBox.top - 1 && line.bottom <= cardBox.bottom + 1));
  reportCheck(localFailures, Boolean(identity && identity.scrollWidth <= identity.clientWidth + 1 &&
    identity.scrollHeight <= identity.clientHeight + 1 && visibleLinesFit),
    `${label}: task code or ID is clipped inside the branch card`);
  return {visibleIdentity, box: cardBox};
}

function checkIdentityCards(doc, label, localFailures) {
  const visibleIdentities = [];
  const boxes = [];
  for (const node of mapNodes(doc)) {
    const task = taskById.get(node.dataset.branchTask);
    if (!task) continue;
    const checked = checkIdentityCard(doc, node, task, label, localFailures);
    visibleIdentities.push(checked.visibleIdentity);
    boxes.push(checked.box);
  }
  reportCheck(localFailures, new Set(visibleIdentities).size === visibleIdentities.length,
    `${label}: repository and task IDs do not uniquely identify the visible cards`);
  if (boxes.length) {
    const widths = boxes.map(box => box.width), heights = boxes.map(box => box.height);
    reportCheck(localFailures, Math.max(...widths) - Math.min(...widths) <= 1,
      `${label}: canonical identity cards vary in width`);
    reportCheck(localFailures, Math.max(...heights) - Math.min(...heights) <= 2,
      `${label}: canonical identity cards vary in height`);
  }
}

function checkScaleControls(doc, label, localFailures) {
  const plot = doc.querySelector("#branch-plot");
  const frame = plot?.closest(".branch-diagram-frame");
  const controls = frame?.querySelector(".branch-scale-controls");
  reportCheck(localFailures, Boolean(frame && controls), `${label}: responsive scale controls are missing`);
  if (!frame || !controls) return;
  const frameBox = rect(frame), controlsBox = rect(controls);
  reportCheck(localFailures, controlsBox.width > 0 && controlsBox.height > 0 &&
    controlsBox.left >= frameBox.left - 1 && controlsBox.right <= frameBox.right + 1 &&
    controlsBox.top >= frameBox.top - 1 && controlsBox.bottom <= frameBox.bottom + 1,
    `${label}: scale controls escape the graph frame`);
  reportCheck(localFailures, controls.scrollWidth <= controls.clientWidth + 1 &&
    controls.scrollHeight <= controls.clientHeight + 1,
    `${label}: scale controls overflow their wrapped surface`);
  const buttons = [...controls.querySelectorAll("button[data-zoom]")];
  reportCheck(localFailures, buttons.length === 4 && buttons.every(button => {
    const box = rect(button);
    return box.width > 0 && box.height > 0 && box.left >= controlsBox.left - 1 &&
      box.right <= controlsBox.right + 1 && box.top >= controlsBox.top - 1 &&
      box.bottom <= controlsBox.bottom + 1 && button.getAttribute("aria-controls") === plot.id;
  }), `${label}: scale buttons are clipped or disconnected from the plot`);
}

function checkGraphGeometry(doc, win, width, scale, localFailures, measurement) {
  const plot = doc.querySelector("#branch-plot");
  const nodeIds = new Set(mapNodes(doc).map(node => node.dataset.branchTask));
  const paths = [...doc.querySelectorAll("#branch-plot svg path[data-from][data-to]")];
  const expected = [
    ["HUB-021", "HUB-024"], ["HUB-021", "HUB-026"],
    ["HUB-024", "HUB-025"], ["HUB-026", "HUB-025"],
  ];
  checkUniqueGraph(doc, `${width}/${scale}`, localFailures);
  const pairs = new Set(paths.map(path => `${path.dataset.from}\u0000${path.dataset.to}`));
  for (const [from, to] of expected) {
    reportCheck(localFailures, pairs.has(`${from}\u0000${to}`), `${width}/${scale}: missing SVG path ${from} -> ${to}`);
  }
  reportCheck(localFailures, paths.length >= expected.length, `${width}/${scale}: SVG dependency paths are missing`);
  for (const path of paths) {
    reportCheck(localFailures, path.namespaceURI === "http://www.w3.org/2000/svg" && path.localName === "path",
      `${width}/${scale}: dependency connector is not an SVG path`);
    reportCheck(localFailures, Boolean(path.getAttribute("marker-end")),
      `${width}/${scale}: dependency path has no direction marker`);
    let length = 0;
    try { length = path.getTotalLength(); } catch { /* invalid SVG path is reported below */ }
    reportCheck(localFailures, Number.isFinite(length) && length > 0,
      `${width}/${scale}: dependency path has no measurable geometry`);
    if (length <= 0) continue;
    const source = selectedNode(doc, path.dataset.from);
    const target = selectedNode(doc, path.dataset.to);
    if (!source || !target) continue; // The synthetic unknown predecessor has no invented task node.
    const start = svgPoint(path, 0, win), end = svgPoint(path, length, win);
    reportCheck(localFailures, endpointAtPort(start, source, "right"),
      `${width}/${scale}: ${path.dataset.from} path start misses the source port`);
    reportCheck(localFailures, endpointAtPort(end, target, "left"),
      `${width}/${scale}: ${path.dataset.to} path end misses the target port`);
  }

  for (const id of ["HUB-021", "HUB-024", "HUB-025", "HUB-026"]) {
    reportCheck(localFailures, nodeIds.has(id), `${width}/${scale}: branch task ${id} is missing`);
  }
  const boxes = Object.fromEntries(["HUB-021", "HUB-024", "HUB-025", "HUB-026"]
    .map(id => [id, rect(selectedNode(doc, id))]));
  reportCheck(localFailures,
    Math.abs(boxes["HUB-024"].x - boxes["HUB-026"].x) <= 1 &&
    Math.abs(boxes["HUB-024"].width - boxes["HUB-026"].width) <= 1,
    `${width}/${scale}: parallel children do not share a column`);
  reportCheck(localFailures, boxes["HUB-021"].x < boxes["HUB-024"].x &&
    boxes["HUB-025"].x > boxes["HUB-024"].x,
    `${width}/${scale}: split/join stages are not ordered left to right`);
  reportCheck(localFailures, Math.abs(boxes["HUB-024"].y - boxes["HUB-026"].y) > 1,
    `${width}/${scale}: parallel children share the same track position`);
  const nodeBoxes = mapNodes(doc).map(rect);
  if (nodeBoxes.length) {
    const widths = nodeBoxes.map(box => box.width), heights = nodeBoxes.map(box => box.height);
    reportCheck(localFailures, Math.max(...widths) - Math.min(...widths) <= 1,
      `${width}/${scale}: task node widths vary within one graph`);
    reportCheck(localFailures, Math.max(...heights) - Math.min(...heights) <= 2,
      `${width}/${scale}: task node heights vary within one graph`);
  }
  checkScaleControls(doc, `${width}/${scale}`, localFailures);
  measurement.graphNodes = boxes;
  measurement.svgEdges = paths.map(path => ({from: path.dataset.from, to: path.dataset.to,
    markerEnd: path.getAttribute("marker-end"), length: path.getTotalLength()}));
  measurement.plot = {width: rect(plot).width, clientWidth: plot.clientWidth,
    scrollWidth: plot.scrollWidth, scrollLeft: plot.scrollLeft,
    overflowX: win.getComputedStyle(plot).overflowX};
}

async function checkDirectRenderer(doc, width, scale, localFailures, measurement) {
  const {createBranchDiagram} = await import("./ui/branch-diagram.mjs");
  const host = doc.createElement("div");
  host.id = "branch-direct-probe";
  host.className = doc.querySelector("#branch-plot")?.className || "";
  host.style.cssText = `position:absolute;left:-10000px;top:0;width:${Math.max(width, 320)}px;height:360px;overflow:auto;visibility:hidden`;
  doc.body.append(host);
  let renderer;
  try {
    renderer = createBranchDiagram(host, () => {});
    const baseById = new Map(tasks.map(task => [task.id, task]));
    const longTask = {...taskById.get("HUB-024"),
      title: "分岐図の長い作業名を折り返して最後まで読めることを確認する確認用ラベルです。".repeat(2)};
    const scoped = tasks.filter(task => task.projectId === "hub").map(task => task.id === longTask.id ? longTask : task);
    const catalog = {edges, repos: repositoryById, byId: new Map(baseById).set(longTask.id, longTask)};
    renderer.setGraph(catalog, scoped);
    renderer.update(demoFrame(0), longTask.id);
    await paint(doc.defaultView);
    await waitFor(() => [...host.querySelectorAll("svg path[data-from][data-to]")].every(path => {
      try { return path.getTotalLength() > 0; } catch { return false; }
    }), `${width}/${scale} direct SVG routes`);
    const longNode = host.querySelector('[data-branch-task="HUB-024"]');
    const longBox = longNode ? rect(longNode) : null;
    const longMetrics = longNode ? {width: longNode.clientWidth, scrollWidth: longNode.scrollWidth,
      height: longNode.clientHeight, scrollHeight: longNode.scrollHeight} : null;
    const visibleLabel = normalizedText(longNode);
    const accessibleLabel = longNode?.getAttribute("aria-label") || "";
    reportCheck(localFailures, Boolean(longNode && (visibleLabel.includes(longTask.title) || accessibleLabel.includes(longTask.title))),
      `${width}/${scale}: long task label was truncated from the branch node`);
    reportCheck(localFailures, Boolean(longBox && longBox.width > 0 && longBox.height > 0),
      `${width}/${scale}: long task probe did not use branch plot geometry`);
    measurement.directRenderer = {longBox, longLabel: longMetrics};
    if (longNode) {
      reportCheck(localFailures, longNode.scrollWidth <= longNode.clientWidth + 1,
        `${width}/${scale}: long branch label overflows node width`);
      reportCheck(localFailures, longNode.scrollHeight <= longNode.clientHeight + 1,
        `${width}/${scale}: long branch label is clipped vertically`);
    }

    const shortIdentityTask = taskById.get("task:viewer:device:pr:122");
    const longId = "task:viewer:device:pull-request:122:reviewed-2026-12-05";
    const longIdentityTask = {...shortIdentityTask, id: longId, code: "", title: "Long task identifier probe"};
    const identityTasks = [shortIdentityTask, longIdentityTask];
    const identityCatalog = {edges: [], repos: repositoryById,
      byId: new Map(identityTasks.map(task => [task.id, task]))};
    renderer.setGraph(identityCatalog, identityTasks);
    renderer.update(demoFrame(0), longId);
    await paint(doc.defaultView);
    const identityNodes = [...host.querySelectorAll("[data-branch-task]")];
    const identityBoxes = [];
    reportCheck(localFailures, identityNodes.length === identityTasks.length,
      `${width}/${scale}: long-identifier probe did not render both identity cases`);
    for (const task of identityTasks) {
      const node = identityNodes.find(candidate => candidate.dataset.branchTask === task.id);
      if (node) {
        identityBoxes.push(checkIdentityCard(doc, node, task, `${width}/${scale} direct renderer`, localFailures).box);
      }
    }
    if (identityBoxes.length === identityTasks.length) {
      const widths = identityBoxes.map(box => box.width), heights = identityBoxes.map(box => box.height);
      reportCheck(localFailures, Math.max(...widths) - Math.min(...widths) <= 1 &&
        Math.max(...heights) - Math.min(...heights) <= 2,
        `${width}/${scale}: short and long identifier cards have different dimensions`);
    }
    measurement.directRenderer.longIdentity = {id: longId, boxes: identityBoxes};

    renderer.setGraph(catalog, []);
    renderer.update(demoFrame(0), undefined);
    const emptyNodeCount = host.querySelectorAll("[data-branch-task]").length;
    reportCheck(localFailures, host.querySelectorAll("[data-branch-task]").length === 0,
      `${width}/${scale}: empty graph retained stale task nodes`);
    reportCheck(localFailures, Boolean(normalizedText(host)),
      `${width}/${scale}: empty graph has no explanatory content`);

    const revised = {...catalog, edges: edges.filter(edge => edge.id !== "edge-hub-021-024")};
    renderer.setGraph(revised, scoped);
    renderer.update(demoFrame(0), longTask.id);
    const revisionPaths = [...host.querySelectorAll("svg path[data-from][data-to]")];
    reportCheck(localFailures, !revisionPaths.some(path => path.dataset.from === "HUB-021" && path.dataset.to === "HUB-024"),
      `${width}/${scale}: graph revision retained a removed edge`);
    reportCheck(localFailures, Boolean(host.querySelector('[data-branch-task="HUB-024"]')),
      `${width}/${scale}: graph revision lost its selected task node`);
    measurement.directRenderer.emptyNodes = emptyNodeCount;
    measurement.directRenderer.revisionNodes = host.querySelectorAll("[data-branch-task]").length;
    measurement.directRenderer.revisionEdges = revisionPaths.length;
  } finally {
    renderer?.dispose();
    host.remove();
  }
}

async function openApp(iframe, width, scale) {
  const loaded = new Promise((resolve, reject) => {
    iframe.addEventListener("load", resolve, {once: true});
    iframe.addEventListener("error", reject, {once: true});
  });
  // Start on the explicit list route so the original list-to-branch flow remains covered.
  iframe.src = "./index.html?view=progress";
  document.body.append(iframe);
  await loaded;
  const doc = iframe.contentDocument, win = iframe.contentWindow;
  doc.documentElement.style.scrollbarWidth = "none";
  doc.documentElement.style.fontSize = `${16 * scale / 100}px`;
  await paint(win);
  return {doc, win};
}

async function followAndReturnReview(iframe, expectedTask, method, failures) {
  const label = "review " + method;
  const app = iframe.contentDocument;
  app.querySelector("#open-task").click();
  const review = app.querySelector("#task-review");
  reportCheck(failures, visible(review), label + ": detail has no visible review link");
  if (!visible(review)) return;
  review.click();
  await waitFor(() => iframe.contentDocument?.querySelector("#back-to-map")?.getAttribute("href") &&
    iframe.contentDocument.readyState === "complete", label + " load");
  const back = iframe.contentDocument.querySelector("#back-to-map");
  const expected = new URL(back.href);
  reportCheck(failures, expected.searchParams.get("task") === expectedTask &&
    expected.searchParams.get("mode") === "task" && expected.hash === "#task-review",
    label + ": incorrect return address");
  if (method === "history.back") iframe.contentWindow.history.back();
  else back.click();
  await waitFor(() => visible(iframe.contentDocument?.querySelector("#task-detail")) &&
    iframe.contentDocument.activeElement?.id === "task-review", label + " detail return");
  const returned = iframe.contentDocument;
  reportCheck(failures, currentTask(returned) === expectedTask, label + ": incorrect review task");
  returned.querySelector("#task-back").click();
  await waitFor(() => visible(iframe.contentDocument?.querySelector("#branch-view")) &&
    markedSelected(selectedNode(iframe.contentDocument, expectedTask)), label + " graph return");
}

async function runCase(width, scale) {
  const localFailures = [];
  const measurement = {width, textScalePercent: scale};
  const iframe = document.createElement("iframe");
  iframe.title = `Xpotato Hub branch ${width}px ${scale}%`;
  iframe.style.cssText = `border:0;height:1400px;width:${width}px;vertical-align:top`;
  try {
    const {doc, win} = await openApp(iframe, width, scale);
    const label = `${width}/${scale}`;
    reportCheck(localFailures, doc.documentElement.clientWidth === width, `${label}: app viewport width mismatch`);
    for (const resource of externalResources(win)) localFailures.push(`${label}: external browser request ${resource}`);

    const listView = doc.querySelector("#list-view"), branchView = doc.querySelector("#branch-view");
    const taskList = doc.querySelector("#task-list"), taskRows = [...doc.querySelectorAll("#task-list [data-task]")];
    reportCheck(localFailures, visible(listView) && doc.querySelector('#nav [data-page="progress"]')?.getAttribute("aria-current") === "page",
      `${label}: explicit progress/list route is not usable`);
    reportCheck(localFailures, Boolean(taskList && taskRows.length), `${label}: task list is empty`);
    reportCheck(localFailures, Boolean(branchView && doc.querySelector('#nav [data-page="overview"]')),
      `${label}: overview branch route is missing`);

    reportCheck(localFailures, await selectFromVisibleList(doc, win, "HUB-024", localFailures, label),
      `${label}: visible task-list selection failed`);
    doc.querySelector('#nav [data-page="overview"]')?.click();
    await paint(win);
    reportCheck(localFailures, visible(branchView) && doc.querySelector('#nav [data-page="overview"]')?.getAttribute("aria-current") === "page",
      `${label}: overview branch view did not open from the list route`);
    reportCheck(localFailures, currentTask(doc) === "HUB-024",
      `${label}: switching to overview lost task selection`);
    reportCheck(localFailures, Boolean(doc.querySelector("#branch-detail .focus-pr") && doc.querySelector("#branch-detail .focus-ci")),
      `${label}: selected graph panel omits observed PR/CI rows`);

    const plot = doc.querySelector("#branch-plot"), detail = doc.querySelector("#branch-detail");
    reportCheck(localFailures, Boolean(plot && detail && rect(detail).top >= rect(plot).bottom - 1),
      `${label}: selected detail is not below the graph plot`);
    const nodes = mapNodes(doc);
    reportCheck(localFailures, nodes.length >= 4, `${label}: branch task nodes are missing`);
    for (const node of nodes) {
      const task = taskById.get(node.dataset.branchTask);
      const text = normalizedText(node), accessible = node.getAttribute("aria-label") || "";
      reportCheck(localFailures, node.localName === "button" && node.type === "button" && node.tabIndex >= 0,
        `${label}: branch task ${node.dataset.branchTask} is not a semantic keyboard target`);
      reportCheck(localFailures, Boolean(task && (text.includes(task.code) || text.includes(task.id)) &&
        (text.includes(task.title) || accessible.includes(task.title))),
        `${label}: branch task ${node.dataset.branchTask} hides its identity or title`);
      reportCheck(localFailures, node.scrollWidth <= node.clientWidth + 1 && node.scrollHeight <= node.clientHeight + 1,
        `${label}: branch task ${node.dataset.branchTask} clips its label`);
    }
    checkIdentityCards(doc, label, localFailures);
    await waitFor(() => {
      const paths = [...doc.querySelectorAll("#branch-plot svg path[data-from][data-to]")];
      return paths.length >= 4 && paths.every(path => {
        try { return path.getTotalLength() > 0; } catch { return false; }
      });
    }, `${label} routed SVG paths`);
    checkGraphGeometry(doc, win, width, scale, localFailures, measurement);
    const plotBox = rect(plot), progressBox = rect(doc.querySelector("#progress"));
    reportCheck(localFailures, plotBox.width <= progressBox.width + 1,
      `${label}: branch plot exceeds its progress panel`);
    reportCheck(localFailures, rect(branchView).width <= rect(doc.querySelector("#progress")).width + 1,
      `${label}: branch view exceeds its progress panel`);
    reportCheck(localFailures, doc.documentElement.scrollWidth <= doc.documentElement.clientWidth + 1 &&
      doc.body.scrollWidth <= doc.documentElement.clientWidth + 1,
      `${label}: app page overflows horizontally outside the plot`);

    selectedNode(doc, "HUB-021")?.focus();
    const hub024 = selectedNode(doc, "HUB-024");
    hub024?.click();
    await paint(win);
    const selected024 = selectedNode(doc, "HUB-024");
    reportCheck(localFailures, Boolean(selected024 && markedSelected(selected024)), `${label}: clicking a graph node did not select HUB-024`);
    reportCheck(localFailures, normalizedText(doc.querySelector("#branch-selection")).includes(taskById.get("HUB-024").title),
      `${label}: selecting a graph node did not update selected details`);
    reportCheck(localFailures, doc.activeElement === selected024,
      `${label}: current graph tap did not move keyboard focus to HUB-024`);

    doc.querySelector('#nav [data-page="progress"]')?.click();
    await paint(win);
    reportCheck(localFailures, visible(listView) && currentTask(doc) === "HUB-024",
      `${label}: returning to project progress lost selected task`);
    doc.querySelector('#nav [data-page="overview"]')?.click();
    await paint(win);
    reportCheck(localFailures, visible(branchView) && markedSelected(selectedNode(doc, "HUB-024")),
      `${label}: returning to overview lost selected task`);

    const scrollViewport = findScrollViewport(plot, selectedNode(doc, "HUB-025"), win);
    scrollViewport.scrollLeft = 0;
    reportCheck(localFailures, await selectFromVisibleList(doc, win, "HUB-025", localFailures, label),
      `${label}: selecting a task from the visible list failed`);
    doc.querySelector('#nav [data-page="overview"]')?.click();
    await paint(win);
    const hub025 = selectedNode(doc, "HUB-025");
    reportCheck(localFailures, Boolean(hub025 && markedSelected(hub025) &&
      normalizedText(doc.querySelector("#branch-selection")).includes(taskById.get("HUB-025").title)),
      `${label}: selected task did not persist while returning to overview`);
    reportCheck(localFailures, fullyVisibleWithin(hub025, scrollViewport),
      `${label}: selected task was not revealed inside the plot viewport`);
    hub025?.focus();
    reportCheck(localFailures, doc.activeElement === hub025,
      `${label}: selected graph node cannot receive keyboard focus`);

    reportCheck(localFailures, setSelect(doc, win, "#project", "viewer"), `${label}: project selector is unavailable`);
    await paint(win);
    const viewerSelected = currentTask(doc);
    checkIdentityCards(doc, `${label} viewer`, localFailures);
    checkScaleControls(doc, `${label} viewer`, localFailures);
    reportCheck(localFailures, Boolean(viewerSelected && selectedNode(doc, viewerSelected) && markedSelected(selectedNode(doc, viewerSelected))),
      `${label}: changing project did not select a task in the new graph`);
    const candidateFrom = "task:viewer:device:pr:122", candidateTo = "task:viewer:paper:pr:126";
    reportCheck(localFailures, Boolean(selectedNode(doc, candidateTo)), `${label}: viewer Paper task is missing`);
    const candidatePath = [...doc.querySelectorAll("#branch-plot svg path[data-from][data-to]")]
      .some(path => path.dataset.from === candidateFrom && path.dataset.to === candidateTo && path.getAttribute("marker-end"));
    reportCheck(localFailures, candidatePath, `${label}: candidate dependency is missing from the viewer graph`);
    checkUniqueGraph(doc, `${label} viewer`, localFailures);
    reportCheck(localFailures, await selectFromVisibleList(doc, win, candidateTo, localFailures, label),
      `${label}: selecting the viewer task from the visible list failed`);
    doc.querySelector('#nav [data-page="overview"]')?.click();
    await paint(win);
    reportCheck(localFailures, currentTask(doc) === candidateTo,
      `${label}: mode switch lost the viewer selection`);
    reportCheck(localFailures, setSelect(doc, win, "#project", "*"), `${label}: all-project view is unavailable`);
    await paint(win);
    reportCheck(localFailures, currentTask(doc) === candidateTo,
      `${label}: switching to all projects lost the selected viewer task`);
    reportCheck(localFailures, setSelect(doc, win, "#project", "hub"), `${label}: returning to hub project failed`);
    await paint(win);
    checkUniqueGraph(doc, `${label} hub return`, localFailures);
    reportCheck(localFailures, currentTask(doc) === "HUB-025" &&
      Boolean(markedSelected(selectedNode(doc, "HUB-025"))), `${label}: switching back to the hub lost its prior selection`);

    reportCheck(localFailures, await selectFromVisibleList(doc, win, "HUB-028", localFailures, label),
      `${label}: selecting the unknown-dependency task from the visible list failed`);
    doc.querySelector('#nav [data-page="overview"]')?.click();
    await paint(win);
    const unknownPaths = [...doc.querySelectorAll('#branch-plot svg path[data-from][data-to]')]
      .filter(path => path.dataset.to === "HUB-028");
    reportCheck(localFailures, Boolean(selectedNode(doc, "HUB-028") && markedSelected(selectedNode(doc, "HUB-028"))),
      `${label}: unknown-dependency task is missing or cannot be selected`);
    reportCheck(localFailures, unknownPaths.length > 0 && unknownPaths.some(path =>
      path.dataset.from === "" || !taskById.has(path.dataset.from)),
      `${label}: unknown predecessor was dropped or invented as a task node`);
    reportCheck(localFailures, /不明|未確認|未取得|参照元/.test(normalizedText(detail)),
      `${label}: unknown dependency is not explained in selected details`);

    reportCheck(localFailures, await selectFromVisibleList(doc, win, "HUB-024", localFailures, label),
      `${label}: HUB-024 could not be restored through the visible task list`);
    doc.querySelector('#nav [data-page="overview"]')?.click();
    await paint(win);
    doc.querySelector('#nav [data-page="agents"]')?.click();
    await paint(win);
    const agentGroups = [...doc.querySelectorAll("#agent-map .agent-task-group")];
    const hubGroup = doc.querySelector('#agent-map .agent-task-group[data-task-id="HUB-024"]');
    const expectedRuns = readTask(prepareFrame(demoFrame(0), tasks), taskById.get("HUB-024")).activity.runs;
    const hubEntries = [...(hubGroup?.querySelectorAll(".agent-entry") || [])];
    reportCheck(localFailures, agentGroups.length > 0 && hubEntries.length === expectedRuns.length && hubEntries.length > 0,
      `${label}: actual HUB-024 agent runs are missing or conflated`);
    for (const entry of hubEntries) {
      const summary = entry.querySelector(".agent-row");
      const identity = entry.querySelector(".agent-identity");
      const state = entry.querySelector(".agent-run-state");
      const facts = [...entry.querySelectorAll(".agent-row-facts .agent-fact")];
      reportCheck(localFailures, Boolean(summary && identity && normalizedText(identity) && state && normalizedText(state)),
        `${label}: agent provider or individual status is missing`);
      reportCheck(localFailures, facts.length >= 2 && facts.every(fact => normalizedText(fact.querySelector(".field-value"))),
        `${label}: agent phase or machine is missing`);
      const details = entry.querySelector(".agent-expanded");
      const detailLabels = [...(details?.querySelectorAll("dt") || [])].map(normalizedText);
      reportCheck(localFailures, detailLabels.includes("鮮度") && detailLabels.includes("接続"),
        `${label}: agent freshness and connectivity are not separately exposed`);
    }
    reportCheck(localFailures, agentGroups.some(group => group.querySelector(".agent-task-state")) &&
      hubEntries.some(entry => entry.querySelector(".agent-run-state")),
      `${label}: task status and agent status are not separate fields`);
    const staleExpected = expectedRuns.some(run => run.freshness !== "fresh");
    if (staleExpected) reportCheck(localFailures, hubEntries.some(entry => /更新途絶|接続途絶|更新待ち|最終観測/.test(normalizedText(entry))),
      `${label}: stale agent state was not preserved`);
    doc.querySelector('#nav [data-page="overview"]')?.click();
    await paint(win);
    reportCheck(localFailures, visible(branchView) && currentTask(doc) === "HUB-024",
      `${label}: returning from agent view lost overview selection`);

    await checkDirectRenderer(doc, width, scale, localFailures, measurement);

    if (width === 960 && scale === 100) {
      await followAndReturnReview(iframe, "HUB-024", "history.back", localFailures);
      await followAndReturnReview(iframe, "HUB-024", "back-to-map", localFailures);
    }

    const finalDoc = iframe.contentDocument;
    const finalWidth = finalDoc.documentElement.clientWidth;
    reportCheck(localFailures, finalDoc.documentElement.scrollWidth <= finalWidth + 1 &&
      finalDoc.body.scrollWidth <= finalWidth + 1, `${label}: page overflowed after state changes`);
    reportCheck(localFailures, finalDoc.querySelector("#branch-detail").scrollWidth <=
      finalDoc.querySelector("#branch-detail").clientWidth + 1, `${label}: selected detail overflows horizontally`);
    measurement.finalProject = finalDoc.querySelector("#project")?.value;
    measurement.finalSelection = currentTask(finalDoc);
    measurement.failures = localFailures;
  } catch (error) {
    localFailures.push(`${width}/${scale}: ${error?.stack || error}`);
  } finally {
    iframe.remove();
  }
  failures.push(...localFailures);
  measurements.push(measurement);
}

for (const width of [320, 390, 960]) {
  for (const scale of [100, 200]) await runCase(width, scale);
}

output.dataset.outcome = failures.length ? "FAIL" : "PASS";
output.className = output.dataset.outcome === "PASS" ? "pass" : "fail";
output.textContent = JSON.stringify({outcome: output.dataset.outcome,
  source: "index.html, app.mjs, ui/branch-diagram.mjs, demo.mjs",
  viewports: [320, 390, 960], textScalePercent: [100, 200],
  verified: ["list and branch modes", "HUB-021 split and HUB-025 join geometry", "SVG endpoints and arrows",
    "selection, focus and reveal", "project and mode restoration", "unknown and candidate dependencies",
    "agent provider, machine, freshness and status", "long labels and renderer revisions", "review browser back and explicit return"],
  measurements, failures}, null, 2);
