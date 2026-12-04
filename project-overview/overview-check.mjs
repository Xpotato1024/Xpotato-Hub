const result = document.getElementById("result");
const failures = [];
const cases = [];
const measurements = [];
const viewerTasks = new Set([
  "VIEW-012",
  "task:viewer:sim:pr:122",
  "task:viewer:device:pr:122",
  "task:viewer:paper:pr:126",
]);
const paperTask = "task:viewer:paper:pr:126";
const simTask = "task:viewer:sim:pr:122";
const pageSelectors = {
  overview: "#branch-view",
  progress: "#list-view",
  agents: "#agents",
  relations: "#relations",
  history: "#history",
  review: "#review-context",
};
const record = (ok, message, target = failures) => { if (!ok) target.push(message); };
const visible = element => Boolean(element && !element.hidden && element.getClientRects().length);
const normalizedText = element => (element?.innerText || element?.textContent || "").replace(/\s+/g, " ").trim();
const paint = win => new Promise(resolve => win.requestAnimationFrame(() => win.requestAnimationFrame(resolve)));

function currentURL(iframe) {
  try { return new URL(iframe.contentWindow.location.href); }
  catch { return null; }
}

function sameRoute(actual, expected) {
  if (!actual || actual.origin !== expected.origin || actual.pathname !== expected.pathname) return false;
  for (const [key, value] of expected.searchParams) {
    if (actual.searchParams.get(key) !== value) return false;
  }
  return !expected.hash || actual.hash === expected.hash;
}

function sameDocumentURL(actual, expected) {
  return Boolean(actual && actual.href === expected.href);
}

async function waitFor(test, label, timeoutMs = 5_000) {
  const deadline = performance.now() + timeoutMs;
  while (performance.now() < deadline) {
    try { if (test()) return; } catch { /* navigation can replace the frame document */ }
    await new Promise(resolve => setTimeout(resolve, 25));
  }
  throw new Error(`Timed out waiting for ${label}`);
}

function setRootText(iframe, scale) {
  const doc = iframe.contentDocument;
  if (!doc?.documentElement) return;
  doc.documentElement.style.scrollbarWidth = "none";
  doc.documentElement.style.fontSize = `${16 * scale / 100}px`;
}

async function loadDirect(iframe, target, scale, label) {
  const expected = new URL(target, location.href);
  const loaded = new Promise(resolve => iframe.addEventListener("load", resolve, {once: true}));
  iframe.src = expected.href;
  await loaded;
  await waitFor(() => sameDocumentURL(currentURL(iframe), expected), `${label} full URL`);
  await waitFor(() => {
    try {
      return iframe.contentDocument?.readyState === "complete" &&
        iframe.contentDocument.querySelector('#nav a[data-page="overview"]');
    } catch { return false; }
  }, `${label} app mount`);
  setRootText(iframe, scale);
  await paint(iframe.contentWindow);
  return iframe.contentDocument;
}

async function waitForRoute(iframe, expected, page, label) {
  await waitFor(() => {
    const actual = currentURL(iframe);
    const doc = iframe.contentDocument;
    const selector = pageSelectors[page] || page;
    return sameRoute(actual, expected) && visible(doc?.querySelector(selector));
  }, label);
  await paint(iframe.contentWindow);
  return iframe.contentDocument;
}

async function followLink(iframe, link, page, label, messages) {
  if (!link || link.localName !== "a" || !link.href) {
    record(false, `${label}: expected a real same-origin link`, messages);
    return null;
  }
  const expected = new URL(link.href, iframe.contentWindow.location.href);
  record(expected.origin === iframe.contentWindow.location.origin, `${label}: link is not same-origin`, messages);
  const beforeDocument = iframe.contentDocument;
  link.focus({preventScroll: true});
  if (page === "review") {
    const loaded = new Promise(resolve => iframe.addEventListener("load", resolve, {once: true}));
    link.click();
    try {
      await loaded;
      await waitFor(() => currentURL(iframe)?.href === expected.href &&
        iframe.contentDocument !== beforeDocument && iframe.contentDocument?.readyState === "complete" &&
        visible(iframe.contentDocument.querySelector(pageSelectors.review)), label);
      await paint(iframe.contentWindow);
      return iframe.contentDocument;
    } catch (error) {
      record(false, `${label}: ${error.message}`, messages);
      return iframe.contentDocument;
    }
  }
  link.click();
  try {
    return await waitForRoute(iframe, expected, page, label);
  } catch (error) {
    record(false, `${label}: ${error.message}`, messages);
    return iframe.contentDocument;
  }
}

async function waitForHistory(iframe, action, expected, page, label, messages) {
  iframe.contentWindow.history[action]();
  try {
    return await waitForRoute(iframe, expected, page, label);
  } catch (error) {
    record(false, `${label}: ${error.message}`, messages);
    return iframe.contentDocument;
  }
}

function checkNoExternalResources(iframe, label, messages) {
  const win = iframe.contentWindow;
  for (const name of win.performance.getEntriesByType("resource").map(entry => entry.name)) {
    if (name.startsWith("data:")) continue;
    try {
      if (new URL(name, win.location.href).origin !== win.location.origin) {
        record(false, `${label}: external browser request ${name}`, messages);
      }
    } catch {
      record(false, `${label}: unparseable browser request ${name}`, messages);
    }
  }
}

function checkQuery(url, expected, label, messages) {
  for (const [key, value] of Object.entries(expected)) {
    record(url.searchParams.get(key) === value, `${label}: URL ${key} expected ${value}`, messages);
  }
}

function checkOmitted(url, keys, label, messages) {
  for (const key of keys) record(!url.searchParams.has(key), `${label}: URL unexpectedly includes ${key}`, messages);
}

function taskRows(doc) {
  return [...doc.querySelectorAll("#task-list [data-task]")];
}

function agentGroups(doc) {
  return [...doc.querySelectorAll("#agent-map .agent-task-group[data-task-id]")];
}

function selectedNode(doc, task) {
  return doc.querySelector(`#branch-plot button[data-branch-task="${CSS.escape(task)}"]`);
}

function assertPage(doc, page, label, messages) {
  const selector = pageSelectors[page] || page;
  record(visible(doc.querySelector(selector)), `${label}: ${page} page is not visible`, messages);
  const link = doc.querySelector(`#${page === "relations" || page === "history" ? "secondary-nav" : "nav"} [data-page="${page}"]`);
  record(link?.getAttribute("aria-current") === "page", `${label}: ${page} navigation state is missing`, messages);
}

function checkGeometry(iframe, width, scale, label, messages, measurement) {
  const doc = iframe.contentDocument;
  const win = iframe.contentWindow;
  const viewport = doc.documentElement.clientWidth;
  record(viewport === width, `${label}: iframe viewport expected ${width}px`, messages);
  record(doc.documentElement.scrollWidth <= viewport + 1 && doc.body.scrollWidth <= viewport + 1,
    `${label}: app page overflows horizontally`, messages);
  const plot = doc.querySelector("#branch-plot");
  const selected = doc.querySelector('#branch-plot button[aria-pressed="true"], #branch-plot button[aria-selected="true"]');
  if (plot) {
    const plotBox = plot.getBoundingClientRect();
    measurement.plot = {width: plot.clientWidth, scrollWidth: plot.scrollWidth, scrollLeft: plot.scrollLeft,
      top: plot.scrollTop, overflowX: win.getComputedStyle(plot).overflowX};
    if (selected && visible(doc.querySelector("#branch-view"))) {
      const box = selected.getBoundingClientRect();
      measurement.selectedNode = {id: selected.dataset.branchTask, x: box.x, y: box.y, width: box.width, height: box.height};
      record(box.width > 0 && box.height > 0 && plotBox.width > 0,
        `${label}: selected branch node or plot has no measurable geometry`, messages);
    }
  }
  measurement.rootFontSize = win.getComputedStyle(doc.documentElement).fontSize;
  record(measurement.rootFontSize === `${16 * scale / 100}px`, `${label}: root text scale was not applied`, messages);
  measurement.scrollY = win.scrollY;
}

function makeURL(target, params) {
  const url = new URL(target, location.href);
  for (const [key, value] of Object.entries(params)) url.searchParams.set(key, value);
  return url;
}

async function reloadFrame(iframe, scale, label) {
  const loaded = new Promise(resolve => iframe.addEventListener("load", resolve, {once: true}));
  iframe.contentWindow.location.reload();
  await loaded;
  await waitFor(() => iframe.contentDocument?.readyState === "complete" &&
    iframe.contentDocument.querySelector("#main"), `${label} reload`);
  setRootText(iframe, scale);
  await paint(iframe.contentWindow);
}

async function runCase(width, scale) {
  const messages = [];
  const measurement = {width, textScalePercent: scale};
  const iframe = document.createElement("iframe");
  iframe.title = `Project overview ${width}px ${scale}% text`;
  iframe.style.cssText = `border:0;height:1100px;width:${width}px;vertical-align:top`;
  document.body.append(iframe);
  try {
    const base = new URL("./index.html", location.href);
    let doc = await loadDirect(iframe, base, scale, `${width}/${scale} default`);
    const win = iframe.contentWindow;
    const primary = [...doc.querySelectorAll("#nav a[data-page]")].map(link => link.dataset.page);
    const secondary = [...doc.querySelectorAll("#secondary-nav a[data-page]")].map(link => link.dataset.page);
    record(JSON.stringify(primary) === JSON.stringify(["overview", "progress", "agents"]),
      `${width}/${scale}: expected three primary navigation links`, messages);
    record(JSON.stringify(secondary) === JSON.stringify(["relations", "history"]),
      `${width}/${scale}: expected two secondary navigation links`, messages);
    assertPage(doc, "overview", `${width}/${scale} default`, messages);
    record(visible(doc.querySelector("#progress")) && visible(doc.querySelector("#branch-view")) &&
      doc.querySelector("#list-view")?.hidden, `${width}/${scale}: default is not the overview branch`, messages);
    record(doc.querySelector("#branch-view")?.parentElement === doc.querySelector("#progress") &&
      doc.querySelector("#list-view")?.parentElement === doc.querySelector("#progress"),
      `${width}/${scale}: #progress no longer wraps branch and list views`, messages);
    record(win.scrollY === 0, `${width}/${scale}: default route did not start at scroll top`, messages);
    const overviewURL = new URL(doc.querySelector('#nav [data-page="overview"]')?.href || base.href);
    checkQuery(overviewURL, {view: "overview", mode: "branch"}, `${width}/${scale} overview link`, messages);
    const progressURL = new URL(doc.querySelector('#nav [data-page="progress"]')?.href || base.href);
    checkQuery(progressURL, {view: "progress"}, `${width}/${scale} project progress link`, messages);
    checkOmitted(progressURL, ["scope", "mode"], `${width}/${scale} project progress link`, messages);
    const initialSelectedId = doc.querySelector('#branch-plot [aria-pressed="true"]')?.dataset.branchTask;
    const initialTaskProgress = doc.querySelector("#task-progress"), initialTaskAgents = doc.querySelector("#task-agents");
    for (const [link, view] of [[initialTaskProgress, "progress"], [initialTaskAgents, "agents"]]) {
      const target = link && new URL(link.href, win.location.href);
      record(Boolean(link && link.localName === "a" && target?.searchParams.get("scope") === "task" &&
        target.searchParams.get("task") === initialSelectedId &&
        target.searchParams.get("view") === view),
      `${width}/${scale}: #task-${view} is not a real selected-task link`, messages);
    }

    doc = await followLink(iframe, doc.querySelector('#nav [data-page="progress"]'), "progress",
      `${width}/${scale} global progress`, messages) || doc;
    let url = currentURL(iframe);
    checkQuery(url, {view: "progress", project: "hub"}, `${width}/${scale} global progress`, messages);
    checkOmitted(url, ["scope", "mode"], `${width}/${scale} global progress`, messages);
    record(visible(doc.querySelector("#progress")) && doc.querySelector("#branch-view")?.hidden &&
      visible(doc.querySelector("#list-view")), `${width}/${scale}: progress is not the project task list`, messages);
    record(taskRows(doc).length > 1, `${width}/${scale}: project progress was reduced to one task`, messages);

    const project = doc.querySelector("#project");
    record(visible(project), `${width}/${scale}: project selector is not visible`, messages);
    if (project) {
      project.value = "viewer";
      project.dispatchEvent(new win.Event("change", {bubbles: true}));
      await waitFor(() => currentURL(iframe)?.searchParams.get("project") === "viewer" &&
        taskRows(iframe.contentDocument).length === viewerTasks.size, `${width}/${scale} project selection`);
      await paint(win);
      doc = iframe.contentDocument;
    }
    url = currentURL(iframe);
    checkQuery(url, {view: "progress", project: "viewer"}, `${width}/${scale} selected project`, messages);
    checkOmitted(url, ["scope"], `${width}/${scale} selected project`, messages);
    const detailScope = doc.querySelector("#detail-scope"), scopeControl = doc.querySelector("#scope-control");
    record(visible(scopeControl) && detailScope?.localName === "select", `${width}/${scale}: project/task scope control is missing`, messages);
    record(JSON.stringify([...detailScope.options].map(option => option.value)) === JSON.stringify(["project", "task"]),
      `${width}/${scale}: scope options are not project/task`, messages);
    const taskOption = doc.querySelector("#scope-task-option");
    record(Boolean(taskOption && taskOption.value === "task" && !taskOption.hidden && !taskOption.disabled),
      `${width}/${scale}: selected-task scope option is unavailable`, messages);
    const selectedProjectTask = url.searchParams.get("task");
    if (detailScope) {
      detailScope.value = "task";
      detailScope.dispatchEvent(new win.Event("change", {bubbles: true}));
      await waitFor(() => currentURL(iframe)?.searchParams.get("scope") === "task" &&
        taskRows(iframe.contentDocument).length === 1, `${width}/${scale} task scope`);
      await paint(win);
      doc = iframe.contentDocument;
      const scopedURL = currentURL(iframe);
      checkQuery(scopedURL, {view: "progress", project: "viewer", scope: "task", task: selectedProjectTask},
        `${width}/${scale} task scope`, messages);
      record(doc.querySelector("#detail-scope")?.value === "task" &&
        doc.querySelector("#scope-task-option")?.selected && visible(doc.querySelector("#scope-selection")),
        `${width}/${scale}: selected task scope is not reflected in the control`, messages);
      const scopeLabel = doc.querySelector('#scope-control label[for="detail-scope"]');
      const scopeSelection = doc.querySelector("#scope-selection");
      record(Boolean(visible(scopeLabel) && normalizedText(scopeLabel) && visible(scopeSelection)),
        `${width}/${scale}: visible scope labels are missing`, messages);
      for (const [element, name] of [[scopeLabel, "control label"], [scopeSelection, "selected task label"]]) {
        if (!element) continue;
        const box = element.getBoundingClientRect(), parent = scopeControl.getBoundingClientRect();
        const sample = {name, width: box.width, height: box.height, scrollWidth: element.scrollWidth,
          clientWidth: element.clientWidth, scrollHeight: element.scrollHeight, clientHeight: element.clientHeight};
        (measurement.scopeLabels ||= []).push(sample);
        record(box.width > 0 && box.height > 0 && box.left >= parent.left - 1 && box.right <= parent.right + 1 &&
          element.scrollWidth <= element.clientWidth + 1 && element.scrollHeight <= element.clientHeight + 1,
        `${width}/${scale}: ${name} is clipped or extends beyond #scope-control`, messages);
      }
      record(taskRows(doc)[0]?.dataset.task === selectedProjectTask,
        `${width}/${scale}: task scope shows a different task`, messages);
      doc.querySelector('#nav [data-page="progress"]')?.focus({preventScroll: true});
      doc.querySelector('#nav [data-page="progress"]')?.click();
      await waitFor(() => currentURL(iframe)?.searchParams.get("scope") !== "task" &&
        taskRows(iframe.contentDocument).length === viewerTasks.size, `${width}/${scale} scope reset`);
      await paint(win);
      doc = iframe.contentDocument;
      checkOmitted(currentURL(iframe), ["scope"], `${width}/${scale} scope reset`, messages);
      record(taskRows(doc).every(row => viewerTasks.has(row.dataset.task)),
        `${width}/${scale}: project scope contains a task from another project`, messages);
    }

    doc = await followLink(iframe, doc.querySelector('#nav [data-page="overview"]'), "overview",
      `${width}/${scale} return to overview`, messages) || doc;
    const plot = doc.querySelector("#branch-plot");
    record(visible(doc.querySelector("#branch-view")) && currentURL(iframe)?.searchParams.get("mode") === "branch",
      `${width}/${scale}: returning to overview did not restore branch mode`, messages);
    const simNode = selectedNode(doc, simTask);
    record(Boolean(simNode), `${width}/${scale}: selected viewer Sim node is missing`, messages);
    simNode?.click();
    await waitFor(() => currentURL(iframe)?.searchParams.get("task") === simTask &&
      selectedNode(iframe.contentDocument, simTask)?.getAttribute("aria-pressed") === "true",
    `${width}/${scale} selected overview task`);
    await paint(win);
    doc = iframe.contentDocument;
    const revealedSim = selectedNode(doc, simTask), revealPlot = doc.querySelector("#branch-plot");
    if (revealedSim && revealPlot) {
      const nodeBox = revealedSim.getBoundingClientRect(), plotBox = revealPlot.getBoundingClientRect();
      record(doc.activeElement === revealedSim && nodeBox.left >= plotBox.left - 1 && nodeBox.right <= plotBox.right + 1,
        `${width}/${scale}: explicit task selection did not focus and reveal the selected node`, messages);
      measurement.intentionalReveal = {task: simTask, plotScrollLeft: revealPlot.scrollLeft,
        selectedNode: {left: nodeBox.left, right: nodeBox.right, width: nodeBox.width}};
    }
    const scopedProgress = doc.querySelector("#task-progress"), scopedAgents = doc.querySelector("#task-agents");
    for (const [link, view] of [[scopedProgress, "progress"], [scopedAgents, "agents"]]) {
      const target = link && new URL(link.href, win.location.href);
      record(Boolean(link && target?.searchParams.get("view") === view && target.searchParams.get("scope") === "task" &&
        target.searchParams.get("project") === "viewer" && target.searchParams.get("task") === simTask),
      `${width}/${scale}: task-scoped ${view} URL is not canonical`, messages);
    }

    scopedProgress?.focus({preventScroll: true});
    doc = await followLink(iframe, scopedProgress, "progress", `${width}/${scale} scoped task progress`, messages) || doc;
    url = currentURL(iframe);
    checkQuery(url, {view: "progress", project: "viewer", task: simTask, scope: "task"},
      `${width}/${scale} scoped task progress`, messages);
    record(taskRows(doc).length === 1 && taskRows(doc)[0]?.dataset.task === simTask,
      `${width}/${scale}: scoped task progress contains more than the selected task`, messages);
    const progressOrigin = new URL("./index.html", location.href);
    progressOrigin.searchParams.set("project", "viewer");
    progressOrigin.searchParams.set("task", simTask);
    progressOrigin.searchParams.set("view", "overview");
    progressOrigin.searchParams.set("mode", "branch");
    const originLinkId = "task-progress";
    await waitForHistory(iframe, "back", progressOrigin, "overview", `${width}/${scale} back from scoped progress`, messages);
    doc = iframe.contentDocument;
    record(doc.activeElement?.id === originLinkId,
      `${width}/${scale}: browser Back did not focus the launching task-progress link`, messages);
    const selectedAfterBack = selectedNode(doc, simTask);
    record(Boolean(selectedAfterBack && selectedAfterBack.getAttribute("aria-pressed") === "true"),
      `${width}/${scale}: browser Back lost the overview selection`, messages);

    doc = await followLink(iframe, doc.querySelector('#nav [data-page="progress"]'), "progress",
      `${width}/${scale} global project progress`, messages) || doc;
    record(taskRows(doc).length === viewerTasks.size && taskRows(doc).every(row => viewerTasks.has(row.dataset.task)),
      `${width}/${scale}: global progress remained task-scoped`, messages);
    doc = await followLink(iframe, doc.querySelector('#nav [data-page="overview"]'), "overview",
      `${width}/${scale} focused overview return`, messages) || doc;
    const focusedNode = selectedNode(doc, simTask);
    record(doc.activeElement === focusedNode, `${width}/${scale}: overview return did not focus the selected node`, messages);
    if (focusedNode && plot) {
      const box = focusedNode.getBoundingClientRect(), view = plot.getBoundingClientRect();
      record(box.left >= view.left - 1 && box.right <= view.right + 1,
        `${width}/${scale}: overview return did not reveal the selected node`, messages);
    }

    const paperNode = selectedNode(doc, paperTask);
    record(Boolean(paperNode), `${width}/${scale}: viewer Paper node is missing`, messages);
    paperNode?.click();
    await waitFor(() => currentURL(iframe)?.searchParams.get("task") === paperTask,
      `${width}/${scale} selected empty-agent task`);
    await paint(win);
    doc = iframe.contentDocument;
    const taskAgents = doc.querySelector("#task-agents");
    const currentPlot = doc.querySelector("#branch-plot");
    if (currentPlot && currentPlot.scrollWidth > currentPlot.clientWidth + 1) {
      currentPlot.scrollLeft = 0;
      await paint(win);
      measurement.pannedBeforeAgents = {left: currentPlot.scrollLeft, selectedNodeVisible: (() => {
        const node = selectedNode(doc, paperTask), box = node?.getBoundingClientRect(), view = currentPlot.getBoundingClientRect();
        return Boolean(box && box.left >= view.left - 1 && box.right <= view.right + 1);
      })()};
    }
    const beforeAgents = currentPlot ? {left: currentPlot.scrollLeft, top: currentPlot.scrollTop, y: win.scrollY} : null;
    taskAgents?.focus({preventScroll: true});
    doc = await followLink(iframe, taskAgents, "agents", `${width}/${scale} scoped empty agents`, messages) || doc;
    url = currentURL(iframe);
    checkQuery(url, {view: "agents", project: "viewer", task: paperTask, scope: "task"},
      `${width}/${scale} scoped empty agents`, messages);
    record(agentGroups(doc).length === 0 && visible(doc.querySelector("#agent-map .agent-empty")) &&
      Boolean(normalizedText(doc.querySelector("#agent-map .agent-empty"))),
      `${width}/${scale}: an agentless task has no empty-state message`, messages);
    const overviewFromAgents = new URL("./index.html", location.href);
    overviewFromAgents.searchParams.set("project", "viewer");
    overviewFromAgents.searchParams.set("task", paperTask);
    overviewFromAgents.searchParams.set("view", "overview");
    overviewFromAgents.searchParams.set("mode", "branch");
    await waitForHistory(iframe, "back", overviewFromAgents, "overview", `${width}/${scale} back from scoped agents`, messages);
    doc = iframe.contentDocument;
    record(doc.activeElement?.id === "task-agents",
      `${width}/${scale}: browser Back did not focus the launching task-agents link`, messages);
    if (beforeAgents && doc.querySelector("#branch-plot")) {
      const restoredPlot = doc.querySelector("#branch-plot");
      record(restoredPlot.scrollLeft === beforeAgents.left && restoredPlot.scrollTop === beforeAgents.top &&
        win.scrollY === beforeAgents.y, `${width}/${scale}: browser Back did not restore overview scroll`, messages);
      const selected = selectedNode(doc, paperTask);
      if (measurement.pannedBeforeAgents?.selectedNodeVisible === false) {
        const box = selected?.getBoundingClientRect(), view = restoredPlot.getBoundingClientRect();
        record(restoredPlot.scrollLeft === measurement.pannedBeforeAgents.left && Boolean(box &&
          (box.left < view.left - 1 || box.right > view.right + 1)),
        `${width}/${scale}: overview Back did not preserve the deliberately panned plot`, messages);
      }
    }

    doc = await followLink(iframe, doc.querySelector('#nav [data-page="agents"]'), "agents",
      `${width}/${scale} global project agents`, messages) || doc;
    url = currentURL(iframe);
    checkQuery(url, {view: "agents", project: "viewer"}, `${width}/${scale} global project agents`, messages);
    checkOmitted(url, ["scope"], `${width}/${scale} global project agents`, messages);
    record(agentGroups(doc).length > 0 && agentGroups(doc).every(group => viewerTasks.has(group.dataset.taskId)),
      `${width}/${scale}: global agents did not show the selected project's agent groups`, messages);

    doc = await followLink(iframe, doc.querySelector('#secondary-nav [data-page="history"]'), "history",
      `${width}/${scale} history route`, messages) || doc;
    url = currentURL(iframe);
    checkQuery(url, {view: "history", project: "viewer"}, `${width}/${scale} history route`, messages);
    checkOmitted(url, ["scope"], `${width}/${scale} history route`, messages);
    record(doc.querySelectorAll("#review-list .history-row").length > 0,
      `${width}/${scale}: project history has no review rows`, messages);
    const agentsURL = new URL("./index.html", location.href);
    agentsURL.searchParams.set("project", "viewer");
    agentsURL.searchParams.set("task", paperTask);
    agentsURL.searchParams.set("view", "agents");
    await waitForHistory(iframe, "back", agentsURL, "agents", `${width}/${scale} browser Back from history`, messages);
    doc = iframe.contentDocument;
    const historyURL = new URL("./index.html", location.href);
    historyURL.searchParams.set("project", "viewer");
    historyURL.searchParams.set("task", paperTask);
    historyURL.searchParams.set("view", "history");
    await waitForHistory(iframe, "forward", historyURL, "history", `${width}/${scale} browser Forward to history`, messages);

    const historyDirect = makeURL("./index.html", {view: "history", project: "viewer"});
    doc = await loadDirect(iframe, historyDirect, scale, `${width}/${scale} direct project history`);
    checkQuery(currentURL(iframe), {view: "history", project: "viewer"}, `${width}/${scale} direct project history`, messages);
    checkOmitted(currentURL(iframe), ["task", "scope"], `${width}/${scale} direct project history`, messages);
    assertPage(doc, "history", `${width}/${scale} direct project history`, messages);
    await reloadFrame(iframe, scale, `${width}/${scale} direct history`);
    doc = iframe.contentDocument;
    assertPage(doc, "history", `${width}/${scale} reloaded project history`, messages);

    const bareDefault = new URL("./index.html", location.href);
    doc = await loadDirect(iframe, bareDefault, scale, `${width}/${scale} bare default after stored history`);
    assertPage(doc, "overview", `${width}/${scale} bare default after stored history`, messages);
    checkOmitted(currentURL(iframe), ["view", "mode", "project", "task", "scope"],
      `${width}/${scale} bare default after stored history`, messages);
    record(iframe.contentWindow.scrollY === 0, `${width}/${scale}: bare default inherited a previous scroll position`, messages);

    const directTaskAgents = makeURL("./index.html", {view: "agents", project: "viewer", task: paperTask, scope: "task"});
    doc = await loadDirect(iframe, directTaskAgents, scale, `${width}/${scale} direct task agents`);
    assertPage(doc, "agents", `${width}/${scale} direct task agents`, messages);
    record(currentURL(iframe)?.searchParams.get("scope") === "task" && agentGroups(doc).length === 0 &&
      visible(doc.querySelector("#agent-map .agent-empty")), `${width}/${scale}: direct task-agent link did not survive`, messages);
    await reloadFrame(iframe, scale, `${width}/${scale} direct task agents`);
    record(agentGroups(iframe.contentDocument).length === 0 &&
      visible(iframe.contentDocument.querySelector("#agent-map .agent-empty")),
      `${width}/${scale}: reload lost task-scoped empty agents`, messages);

    const directRelations = makeURL("./index.html", {view: "relations", project: "viewer", task: "VIEW-012"});
    doc = await loadDirect(iframe, directRelations, scale, `${width}/${scale} direct relations`);
    assertPage(doc, "relations", `${width}/${scale} direct relations`, messages);
    record(doc.querySelector("#path-task")?.value === "VIEW-012" &&
      normalizedText(doc.querySelector("#full-path")).length > 0,
      `${width}/${scale}: direct relation link lost the selected task`, messages);

    const legacyBranch = makeURL("./index.html", {view: "progress", mode: "branch", project: "viewer", task: simTask});
    doc = await loadDirect(iframe, legacyBranch, scale, `${width}/${scale} legacy branch route`);
    record(visible(doc.querySelector("#branch-view")) &&
      doc.querySelector('#nav [data-page="overview"]')?.getAttribute("aria-current") === "page" &&
      selectedNode(doc, simTask)?.getAttribute("aria-pressed") === "true",
      `${width}/${scale}: legacy progress/branch URL did not open the overview graph`, messages);
    await reloadFrame(iframe, scale, `${width}/${scale} legacy branch`);
    record(visible(iframe.contentDocument.querySelector("#branch-view")) &&
      selectedNode(iframe.contentDocument, simTask)?.getAttribute("aria-pressed") === "true",
      `${width}/${scale}: reload lost the legacy branch route`, messages);

    const reviewRoute = makeURL("./index.html", {view: "overview", mode: "branch", project: "viewer", task: simTask});
    doc = await loadDirect(iframe, reviewRoute, scale, `${width}/${scale} review origin`);
    const reviewLink = doc.querySelector("#branch-review");
    record(visible(reviewLink) && Boolean(reviewLink?.href), `${width}/${scale}: overview review link is missing`, messages);
    if (reviewLink?.href) {
      const reviewURL = new URL(reviewLink.href, win.location.href);
      await followLink(iframe, reviewLink, "review", `${width}/${scale} review page`, messages);
      const reviewDoc = iframe.contentDocument;
      record(reviewURL.pathname.endsWith("/review.html") && visible(reviewDoc.querySelector("#review-context")),
        `${width}/${scale}: selected task review route did not load`, messages);
      const backToMap = reviewDoc.querySelector("#back-to-map");
      const backURL = backToMap?.href && new URL(backToMap.href, reviewDoc.URL);
      record(Boolean(backURL && backURL.hash === "#branch-review" && backURL.searchParams.get("view") === "overview" &&
        backURL.searchParams.get("mode") === "branch" && backURL.searchParams.get("task") === simTask),
        `${width}/${scale}: review return link did not preserve the overview route`, messages);
      if (backToMap && backURL) {
        const expectedMapURL = new URL(backURL.href);
        expectedMapURL.hash = "";
        const reviewDocument = reviewDoc;
        const mapLoaded = new Promise(resolve => iframe.addEventListener("load", resolve, {once: true}));
        backToMap.click();
        await mapLoaded;
        await waitFor(() => currentURL(iframe)?.href === expectedMapURL.href &&
          iframe.contentDocument !== reviewDocument && iframe.contentDocument?.readyState === "complete" &&
          visible(iframe.contentDocument.querySelector("#branch-view")), `${width}/${scale} review return full route`);
        doc = iframe.contentDocument;
        record(doc.activeElement?.id === "branch-review",
          `${width}/${scale}: review return did not focus the originating review link`, messages);
        record(doc.querySelector("#path-task")?.value === simTask &&
          selectedNode(doc, simTask)?.getAttribute("aria-pressed") === "true" &&
          doc.querySelector('#nav [data-page="overview"]')?.getAttribute("aria-current") === "page",
          `${width}/${scale}: review return lost the selected overview route`, messages);
        setRootText(iframe, scale);
        await paint(iframe.contentWindow);
        doc = iframe.contentDocument;
      }
    }

    checkNoExternalResources(iframe, `${width}/${scale} final`, messages);
    checkGeometry(iframe, width, scale, `${width}/${scale} final`, messages, measurement);
  } catch (error) {
    messages.push(`${width}/${scale}: ${error?.stack || error}`);
  } finally {
    iframe.remove();
  }
  cases.push({width, textPercent: scale, outcome: messages.length ? "FAIL" : "PASS", failures: messages});
  failures.push(...messages);
  measurements.push(measurement);
  result.textContent = JSON.stringify({outcome: "RUNNING", cases, failures}, null, 2);
}

for (const width of [320, 390, 960]) {
  for (const scale of [100, 200]) await runCase(width, scale);
}

result.dataset.outcome = failures.length ? "FAIL" : "PASS";
result.className = failures.length ? "fail" : "pass";
result.textContent = JSON.stringify({
  outcome: result.dataset.outcome,
  source: "same-origin index.html, app.mjs, and review.html routes",
  viewports: [320, 390, 960],
  rootTextScalePercent: [100, 200],
  verified: [
    "default overview and canonical primary/secondary navigation",
    "project selector, project scope, selected-task scope, and reversal",
    "scoped task-progress and task-agents links versus project navigation",
    "empty task agents and project agent groups",
    "browser back/forward focus and scroll restoration",
    "direct project-only, scoped, relations, history, and legacy routes with reload",
    "review return, selected-node focus, and branch plot geometry",
  ],
  cases,
  measurements,
  failures,
}, null, 2);
