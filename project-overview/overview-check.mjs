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
const deviceTask = "task:viewer:device:pr:122";
const pageSelectors = {
  overview: "#branch-view",
  progress: "#list-view",
  agents: "#agents",
  history: "#history",
  task: "#task-detail",
  review: "#review-context",
};
const record = (ok, message, target = failures) => { if (!ok) target.push(message); };
const visible = element => Boolean(element && !element.hidden && element.getClientRects().length);
const normalizedText = element => (element?.innerText || element?.textContent || "").replace(/\s+/g, " ").trim();
function panelEvidence(panel) {
  if (!panel) return "";
  const copy = panel.cloneNode(true);
  copy.querySelectorAll("[data-focus-task]").forEach(control => control.remove());
  return normalizedText(copy);
}
function checkFocusHistory(doc, {repositoryId, repositoryName, pr, ciText, ciStatus}, label, messages) {
  const panel = doc.querySelector("#branch-detail");
  const prRow = panel?.querySelector(".focus-pr"), ciRow = panel?.querySelector(".focus-ci");
  record(Boolean(visible(panel) && visible(prRow) && visible(ciRow)),
    `${label}: focused-task PR/CI rows are missing`, messages);
  for (const [row, kind] of [[prRow, "PR"], [ciRow, "CI"]]) {
    if (!row || row.classList.contains("focus-history-empty")) continue;
    const repo = normalizedText(row.querySelector(".focus-history-repository")) ||
      row.dataset.repositoryId || row.getAttribute("data-repository-id");
    record(repo ? repo === repositoryName || repo === repositoryId : false,
      `${label}: ${kind} row lost repository identity`, messages);
    const time = row.querySelector("time"), timeText = normalizedText(time || row.querySelector(".focus-history-time"));
    record(Boolean(timeText && (time ? time.dateTime || timeText : !/未観測|未確認/.test(timeText))),
      `${label}: ${kind} row has no observed time`, messages);
  }
  const prText = normalizedText(prRow), ci = normalizedText(ciRow);
  if (pr) {
    record(normalizedText(prRow?.querySelector(".focus-history-identity")).includes(`PR #${pr}`),
      `${label}: exact PR identity is missing`, messages);
  } else {
    record(/記録なし|履歴なし|観測なし|ありません/.test(prText) &&
      !prRow?.querySelector("time, .focus-history-time"),
      `${label}: missing PR history is not identified`, messages);
  }
  if (ciText) {
    record(normalizedText(ciRow?.querySelector(".focus-history-identity")).includes(ciText),
      `${label}: exact CI record is missing`, messages);
  } else if (ciStatus) {
    record(normalizedText(ciRow?.querySelector(".focus-history-status")).includes(ciStatus),
      `${label}: exact CI status is missing`, messages);
  } else {
    record(/記録なし|履歴なし|観測なし|ありません/.test(ci) &&
      !ciRow?.querySelector("time, .focus-history-time"),
      `${label}: missing CI history is not identified`, messages);
  }
}
function checkCurrentCIHistory(doc, taskId, {repository, pr, status, attempt, observations = true}, label, messages) {
  const row = doc.querySelector(`#review-list .history-row[data-task-id="${CSS.escape(taskId)}"]`);
  record(Boolean(row), `${label}: task-scoped CI/history row ${taskId} is missing`, messages);
  const primary = row?.querySelector(".history-current");
  record(Boolean(primary && visible(primary)), `${label}: current CI block is missing`, messages);
  const ci = primary?.querySelector("[data-ci]");
  record(Boolean(ci && visible(ci)), `${label}: normalized current CI status is missing or hidden`, messages);
  if (status) record(ci?.getAttribute("data-ci") === status,
    `${label}: current CI status must be ${status}`, messages);
  const visibleText = normalizedText(primary);
  if (repository) record(visibleText.includes(repository), `${label}: current CI lost repository identity`, messages);
  if (pr !== null && pr !== undefined) record(visibleText.includes(`PR #${pr}`),
    `${label}: current CI lost evaluated target PR #${pr}`, messages);
  const currentAttempt = primary?.querySelector("details");
  if (attempt !== null && attempt !== undefined && currentAttempt && !currentAttempt.open) {
    currentAttempt.querySelector("summary")?.click();
  }
  const expandedText = normalizedText(primary);
  if (attempt !== null && attempt !== undefined) record(expandedText.includes(`試行 ${attempt}`),
    `${label}: current CI lost attempt ${attempt}`, messages);
  const old = row?.querySelector("details.history-observations");
  if (observations) {
    record(Boolean(old && !old.open && old.querySelector("summary")),
      `${label}: legacy observations must stay in a collapsed disclosure`, messages);
  } else {
    record(!old, `${label}: current-only CI must not invent legacy observations`, messages);
  }
  return {row, primary, old, visibleText, expandedText};
}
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

async function loadDirect(iframe, target, scale, label, expectedTarget = target) {
  const requested = new URL(target, location.href);
  const expected = new URL(expectedTarget, location.href);
  const loaded = new Promise(resolve => iframe.addEventListener("load", resolve, {once: true}));
  iframe.src = requested.href;
  await loaded;
  await waitFor(() => sameRoute(currentURL(iframe), expected), `${label} canonical route`);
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
  const navPage = page === "task" ? "overview" : page;
  const link = doc.querySelector(`#${page === "history" ? "secondary-nav" : "nav"} [data-page="${navPage}"]`);
  record(link?.getAttribute("aria-current") === "page", `${label}: ${navPage} navigation state is missing`, messages);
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

async function followTaskReview(iframe, task, repository, repositoryName, scale, label, messages) {
  const doc = iframe.contentDocument;
  const reviewLink = doc.querySelector("#task-review");
  record(Boolean(reviewLink?.localName === "a" && visible(reviewLink) && reviewLink.href),
    `${label}: task review link is missing`, messages);
  if (!reviewLink?.href) return null;
  const reviewURL = new URL(reviewLink.href, doc.URL);
  checkQuery(reviewURL, {project: "viewer", task, view: "overview", mode: "task", repo: repository, pr: "122"},
    `${label} review route`, messages);
  record(reviewURL.pathname.endsWith("/review.html"), `${label}: task review link did not open review.html`, messages);
  const reviewDoc = await followLink(iframe, reviewLink, "review", `${label} review`, messages);
  if (!reviewDoc) return null;
  const context = reviewDoc.querySelector("#review-context");
  record(Boolean(visible(context) && normalizedText(context).includes("#122") &&
    normalizedText(context).includes(repositoryName)),
  `${label}: review context lost the repository-specific #122 identity`, messages);
  const back = reviewDoc.querySelector("#back-to-map");
  const backURL = back?.href && new URL(back.href, reviewDoc.URL);
  record(Boolean(back && visible(back) && backURL?.hash === "#task-review" &&
    backURL.pathname.endsWith("/index.html") && backURL.searchParams.get("project") === "viewer" &&
    backURL.searchParams.get("view") === "overview" && backURL.searchParams.get("mode") === "task" &&
    backURL.searchParams.get("task") === task),
  `${label}: review return link did not target the canonical task detail`, messages);
  if (!back) return {repository: reviewURL.searchParams.get("repo"), backURL};
  const expectedReturn = backURL && new URL(backURL.href);
  if (expectedReturn) expectedReturn.hash = "";
  const reviewDocument = iframe.contentDocument;
  back.focus({preventScroll: true});
  back.click();
  try {
    await waitFor(() => currentURL(iframe)?.href === expectedReturn?.href &&
      iframe.contentDocument !== reviewDocument && visible(iframe.contentDocument?.querySelector("#task-detail")),
    `${label} canonical task review return`);
  } catch (error) {
    record(false, `${label}: ${error.message}`, messages);
  }
  const restored = iframe.contentDocument;
  if (restored !== reviewDocument) {
    setRootText(iframe, scale);
    await paint(iframe.contentWindow);
    const actual = currentURL(iframe);
    record(Boolean(visible(restored.querySelector("#task-detail")) && actual?.href === expectedReturn?.href &&
      restored.activeElement?.id === "task-review"),
    `${label}: review return did not restore and focus the selected task`, messages);
  }
  return {repository: reviewURL.searchParams.get("repo"), backURL};
}

async function checkDependencyDetail(iframe, width, scale, messages) {
  const route = (mode, task) => makeURL("./index.html", {project: "hub", view: "overview", mode, task});
  const label = `${width}/${scale} dependency detail`;
  const graph = await loadDirect(iframe, route("branch", "HUB-024"), scale, label);
  const style = id => iframe.contentWindow.getComputedStyle(selectedNode(graph, id));
  record(style("HUB-024").backgroundColor === "rgb(231, 238, 251)" &&
    style("HUB-028").backgroundColor === style("HUB-024").backgroundColor &&
    style("HUB-026").backgroundColor === "rgb(231, 243, 233)", label + ": CI/work fills", messages);
  record(style("HUB-024").boxShadow.includes("rgb(88, 60, 164)") &&
    normalizedText(selectedNode(graph, "HUB-024")).includes("担当は作業中"), label + ": selected combined state", messages);
  const running = selectedNode(graph, "HUB-024");
  record(/CI 1\/5 · 残り約\d+分/.test(normalizedText(running)) &&
    running.querySelector("progress")?.value === 1 && running.querySelector("progress")?.max === 5,
    label + ": expected verified job count and ETA", messages);
  record(selectedNode(graph, "HUB-028").querySelector("progress").hidden,
    label + ": incomplete inventory must hide progress", messages);
  const size = running.getBoundingClientRect();
  for (const [task, status] of [["HUB-021","CI失敗 · 未着手"], ["HUB-027","CI失敗 · 対応中"]]) {
    const card = selectedNode(graph, task);
    const box = card.getBoundingClientRect();
    record(normalizedText(card).includes(status) && card.dataset.cardState === "failure" &&
      Math.abs(size.width - box.width) <= 1 && Math.abs(size.height - box.height) <= 1,
      label + ": fixed failed card " + task, messages);
  }

  for (const [id, side] of [["HUB-021", "after"], ["HUB-025", "before"]]) {
    const doc = await loadDirect(iframe, route("task", id), scale, label);
    const path = doc.querySelector(".dependency-path");
    const cards = [...path.querySelectorAll(`.${side} .dependency-rank > li > button`)];
    record(cards.length === 2 && cards.every(card => visible(card) && card.scrollWidth <= card.clientWidth + 1),
      label + ": missing or overflowing sibling", messages);
    if (cards.length !== 2) continue;
    const [a, b] = cards.map(card => card.getBoundingClientRect());
    const anchor = path.querySelector(".dependency-anchor").getBoundingClientRect();
    record(side === "before" ? Math.max(a.bottom, b.bottom) <= anchor.top : anchor.bottom <= Math.min(a.top, b.top),
      label + ": dependency order", messages);
    if (scale === 100) record(Math.abs(a.top - b.top) <= 1 && a.right <= b.left,
      label + ": siblings do not share a row", messages);
    record(doc.documentElement.scrollWidth <= doc.documentElement.clientWidth + 1 &&
      [a, b].every(rect => rect.left >= 0 && rect.right <= width + 1), label + ": horizontal overflow", messages);
  }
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
    record(JSON.stringify(secondary) === JSON.stringify(["history"]),
      `${width}/${scale}: expected secondary navigation links`, messages);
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
    record(!visible(doc.querySelector("#scope-control")),
      `${width}/${scale}: overview exposes the removed task-scope selector`, messages);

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
    const list = doc.querySelector("#task-list"), summary = doc.querySelector("#summary");
    const summaryDisclosure = summary?.closest("details") || summary?.querySelector("details");
    const summaryFollowsList = Boolean(list && summary &&
      (list.compareDocumentPosition(summary) & win.Node.DOCUMENT_POSITION_FOLLOWING));
    record(Boolean(summaryFollowsList && (summary.hidden || summaryDisclosure && !summaryDisclosure.open)),
      `${width}/${scale}: project summary is not collapsed below the task list`, messages);
    record(taskRows(doc).every(row => row.localName === "a" && row.href),
      `${width}/${scale}: task rows are not direct, linkable task controls`, messages);
    record(!visible(doc.querySelector("#scope-control")),
      `${width}/${scale}: progress list still shows the task-scope selector`, messages);
    record(taskRows(doc).every(row => viewerTasks.has(row.dataset.task)),
      `${width}/${scale}: project list contains a task from another project`, messages);

    const simRow = taskRows(doc).find(row => row.dataset.task === simTask);
    record(Boolean(simRow), `${width}/${scale}: Sim #122 task row is missing`, messages);
    if (simRow) {
      simRow.scrollIntoView({block: "center"});
      await paint(win);
      const sourceListURL = currentURL(iframe);
      const sourcePosition = {y: win.scrollY, rowTop: simRow.getBoundingClientRect().top};
      const rowURL = new URL(simRow.href, win.location.href);
      checkQuery(rowURL, {view: "overview", mode: "task", project: "viewer", task: simTask},
        `${width}/${scale} mobile task row`, messages);
      doc = await followLink(iframe, simRow, "task", `${width}/${scale} mobile task row`, messages) || doc;
      const detailURL = currentURL(iframe);
      checkQuery(detailURL, {view: "overview", mode: "task", project: "viewer", task: simTask},
        `${width}/${scale} task detail`, messages);
      checkOmitted(detailURL, ["scope"], `${width}/${scale} task detail`, messages);
      assertPage(doc, "task", `${width}/${scale} task detail`, messages);
      const title = doc.querySelector("#page-name"), path = doc.querySelector("#full-path");
      const context = doc.querySelector("#task-context");
      record(Boolean(visible(title) && normalizedText(title).includes("#122") &&
        normalizedText(title).includes("Codex作業の引継ぎ")),
      `${width}/${scale}: task heading omits the PR code or title`, messages);
      record(Boolean(visible(context) && normalizedText(context).includes("Sim") &&
        normalizedText(context).includes("#122")),
        `${width}/${scale}: selected task repository identity is missing`, messages);
      record(Boolean(visible(path) && normalizedText(path).length > 0),
        `${width}/${scale}: task dependency detail is missing`, messages);
      record(Boolean(doc.querySelector("#task-review")?.localName === "a" && visible(doc.querySelector("#task-review"))),
        `${width}/${scale}: task detail has no review link`, messages);
      const graphLink = doc.querySelector("#task-overview");
      record(Boolean(graphLink?.localName === "a" && visible(graphLink)),
        `${width}/${scale}: task detail has no overview graph breadcrumb`, messages);
      if (graphLink?.href) checkQuery(new URL(graphLink.href, doc.URL),
        {view: "overview", mode: "branch", project: "viewer", task: simTask},
        `${width}/${scale} task graph breadcrumb`, messages);
      const sourceLink = doc.querySelector("#task-back");
      const sourceURL = sourceLink?.href && new URL(sourceLink.href, doc.URL);
      record(Boolean(sourceLink && sourceURL && visible(sourceLink) &&
        sourceURL.pathname === sourceListURL.pathname && sourceURL.searchParams.get("view") === "progress" &&
        sourceURL.searchParams.get("project") === "viewer" &&
        sourceURL.searchParams.get("task") === sourceListURL.searchParams.get("task")),
      `${width}/${scale}: task detail does not name the actual source list`, messages);
      record(doc.documentElement.scrollWidth <= doc.documentElement.clientWidth + 1 &&
        doc.body.scrollWidth <= doc.documentElement.clientWidth + 1,
      `${width}/${scale}: task detail overflows horizontally`, messages);

      await waitForHistory(iframe, "back", sourceListURL, "progress",
        `${width}/${scale} browser Back to source list`, messages);
      doc = iframe.contentDocument;
      const restoredRow = taskRows(doc).find(row => row.dataset.task === simTask);
      record(sameDocumentURL(currentURL(iframe), sourceListURL),
        `${width}/${scale}: browser Back changed the source list URL`, messages);
      record(doc.activeElement === restoredRow || doc.activeElement?.dataset.task === simTask,
        `${width}/${scale}: browser Back did not focus the clicked task row`, messages);
      record(Math.abs(win.scrollY - sourcePosition.y) <= 1 &&
        Math.abs((restoredRow?.getBoundingClientRect().top ?? Infinity) - sourcePosition.rowTop) <= 2,
      `${width}/${scale}: browser Back did not restore the source list position`, messages);
      await waitForHistory(iframe, "forward", detailURL, "task",
        `${width}/${scale} browser Forward to task detail`, messages);
      doc = iframe.contentDocument;
      record(sameDocumentURL(currentURL(iframe), detailURL) && doc.activeElement?.id === "page-name",
        `${width}/${scale}: browser Forward did not reopen and focus task detail`, messages);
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
    checkFocusHistory(doc, {
      repositoryId: "repo:viewer:sim", repositoryName: "Sim", pr: 122,
    }, `${width}/${scale} focused Sim #122`, messages);
    record(normalizedText(doc.querySelector("#branch-selection")).includes("Codex作業の引継ぎ") &&
      panelEvidence(doc.querySelector("#branch-detail")).includes("Sim") &&
      !panelEvidence(doc.querySelector("#branch-detail")).includes("別環境の実行を確認"),
    `${width}/${scale}: Sim focused panel includes the other repository's task`, messages);
    if (revealedSim && revealPlot) {
      const nodeBox = revealedSim.getBoundingClientRect(), plotBox = revealPlot.getBoundingClientRect();
      record(doc.activeElement === revealedSim && nodeBox.left >= plotBox.left - 1 && nodeBox.right <= plotBox.right + 1,
        `${width}/${scale}: explicit task selection did not focus and reveal the selected node`, messages);
      measurement.intentionalReveal = {task: simTask, plotScrollLeft: revealPlot.scrollLeft,
        selectedNode: {left: nodeBox.left, right: nodeBox.right, width: nodeBox.width}};
    }
    record(normalizedText(doc.querySelector("#branch-selection")).includes("#122") &&
      normalizedText(doc.querySelector("#branch-selection")).includes("Codex作業の引継ぎ"),
    `${width}/${scale}: graph selection preview is not compact task context`, messages);
    const relatedDevice = doc.querySelector(`#branch-detail .focus-related[data-focus-task="${CSS.escape(deviceTask)}"]`);
    if (relatedDevice) {
      const pageYBeforeRelated = win.scrollY;
      relatedDevice.click();
      await waitFor(() => currentURL(iframe)?.searchParams.get("task") === deviceTask &&
        currentURL(iframe)?.searchParams.get("mode") === "branch" &&
        selectedNode(iframe.contentDocument, deviceTask)?.getAttribute("aria-pressed") === "true",
      `${width}/${scale} compact related-task selection`);
      await paint(win);
      doc = iframe.contentDocument;
      record(visible(doc.querySelector("#branch-view")) && !visible(doc.querySelector("#task-detail")) &&
        Math.abs(win.scrollY - pageYBeforeRelated) <= 1 && doc.activeElement?.dataset.branchTask === deviceTask,
      `${width}/${scale}: related-task selection left graph context, moved the page, or failed to focus its node`, messages);
      checkFocusHistory(doc, {
        repositoryId: "repo:viewer:device", repositoryName: "Device", pr: 122, ciStatus: "成功",
      }, `${width}/${scale} focused Device #122`, messages);
      record(normalizedText(doc.querySelector("#branch-selection")).includes("別環境の実行を確認") &&
        panelEvidence(doc.querySelector("#branch-detail")).includes("Device") &&
        !panelEvidence(doc.querySelector("#branch-detail")).includes("Codex作業の引継ぎ"),
      `${width}/${scale}: Device focused panel includes Sim's PR #122`, messages);
      const simAgain = selectedNode(doc, simTask);
      simAgain?.click();
      await waitFor(() => currentURL(iframe)?.searchParams.get("task") === simTask &&
        selectedNode(iframe.contentDocument, simTask)?.getAttribute("aria-pressed") === "true",
      `${width}/${scale} return graph focus to Sim`);
      await paint(win);
      doc = iframe.contentDocument;
    } else {
      record(false, `${width}/${scale}: compact related Device #122 control is missing`, messages);
    }
    const branchReview = doc.querySelector("#branch-review");
    const branchDetail = doc.querySelector("#branch-detail");
    const relatedControls = [...(branchDetail?.querySelectorAll("[data-focus-task]") || [])];
    record(Boolean(visible(branchDetail) && relatedControls.length &&
      relatedControls.every(control => control.localName === "button")),
    `${width}/${scale}: focused-task panel is missing compact related-task controls`, messages);
    record(!visible(branchReview) && !branchDetail?.querySelector(".selected-node") &&
      !branchDetail?.querySelector("ol.path, .full-path"),
    `${width}/${scale}: graph renders a competing review or full dependency path`, messages);
    const graphTaskLinks = [...doc.querySelectorAll('#branch-view a[href*="mode=task"]')];
    record(graphTaskLinks.length === 1 && graphTaskLinks[0]?.id === "open-task",
      `${width}/${scale}: graph has competing full-task destinations`, messages);
    const openTask = doc.querySelector("#open-task");
    record(openTask?.matches(".branch-heading a[href]") && visible(openTask) &&
      normalizedText(openTask) === "タスク詳細" && !doc.querySelector('#branch-view a[href="#branch-selection"]'),
      `${width}/${scale}: expected a direct task-detail link at the graph heading`, messages);
    if (openTask?.href) {
      const graphURL = currentURL(iframe);
      const graphPosition = {left: revealPlot?.scrollLeft ?? 0, top: revealPlot?.scrollTop ?? 0, y: win.scrollY};
      const openTaskURL = new URL(openTask.href, win.location.href);
      checkQuery(openTaskURL, {view: "overview", mode: "task", project: "viewer", task: simTask},
        `${width}/${scale} graph task link`, messages);
      doc = await followLink(iframe, openTask, "task", `${width}/${scale} graph task link`, messages) || doc;
      const taskBack = doc.querySelector("#task-back");
      const backURL = taskBack?.href && new URL(taskBack.href, doc.URL);
      record(Boolean(backURL && backURL.pathname === graphURL.pathname &&
        backURL.searchParams.get("view") === "overview" && backURL.searchParams.get("mode") === "branch" &&
        backURL.searchParams.get("task") === simTask && backURL.searchParams.get("project") === "viewer"),
      `${width}/${scale}: task detail does not name the source graph`, messages);
      await waitForHistory(iframe, "back", graphURL, "overview", `${width}/${scale} browser Back to graph`, messages);
      doc = iframe.contentDocument;
      const restoredPlot = doc.querySelector("#branch-plot");
      record(doc.activeElement?.id === "open-task" && restoredPlot?.scrollLeft === graphPosition.left &&
        restoredPlot?.scrollTop === graphPosition.top && win.scrollY === graphPosition.y,
      `${width}/${scale}: browser Back did not restore graph focus and position`, messages);
      await waitForHistory(iframe, "forward", openTaskURL, "task", `${width}/${scale} browser Forward to detail`, messages);
      doc = iframe.contentDocument;
      record(doc.activeElement?.id === "page-name", `${width}/${scale}: Forward did not focus task detail`, messages);
    }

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

    const graphProject = doc.querySelector("#project");
    if (graphProject) {
      graphProject.value = "hub";
      graphProject.dispatchEvent(new win.Event("change", {bubbles: true}));
      await waitFor(() => currentURL(iframe)?.searchParams.get("project") === "hub" &&
        visible(iframe.contentDocument.querySelector("#branch-view")), `${width}/${scale} Hub graph project`);
      const hub024 = selectedNode(iframe.contentDocument, "HUB-024");
      hub024?.click();
      await waitFor(() => currentURL(iframe)?.searchParams.get("task") === "HUB-024" &&
        selectedNode(iframe.contentDocument, "HUB-024")?.getAttribute("aria-pressed") === "true",
      `${width}/${scale} focused HUB-024`);
      await paint(win);
      doc = iframe.contentDocument;
      checkFocusHistory(doc, {
        repositoryId: "repo-hub", repositoryName: "project-overview", pr: 24,
        ciText: "overview-tests", ciStatus: "実行中",
      }, `${width}/${scale} focused HUB-024 history`, messages);
      const hub026 = selectedNode(doc, "HUB-026");
      hub026?.click();
      await waitFor(() => currentURL(iframe)?.searchParams.get("task") === "HUB-026" &&
        selectedNode(iframe.contentDocument, "HUB-026")?.getAttribute("aria-pressed") === "true",
      `${width}/${scale} focused HUB-026`);
      await paint(win);
      doc = iframe.contentDocument;
      checkFocusHistory(doc, {
        repositoryId: "repo-hub", repositoryName: "project-overview",
      }, `${width}/${scale} HUB-026 missing history`, messages);

      graphProject.value = "viewer";
      graphProject.dispatchEvent(new win.Event("change", {bubbles: true}));
      await waitFor(() => currentURL(iframe)?.searchParams.get("project") === "viewer" &&
        visible(iframe.contentDocument.querySelector("#branch-view")), `${width}/${scale} restore viewer graph`);
      doc = iframe.contentDocument;
      const restoreSim = selectedNode(doc, simTask);
      restoreSim?.click();
      await waitFor(() => currentURL(iframe)?.searchParams.get("task") === simTask &&
        selectedNode(iframe.contentDocument, simTask)?.getAttribute("aria-pressed") === "true",
      `${width}/${scale} restore Sim graph selection`);
      await paint(win);
      doc = iframe.contentDocument;
    }

    const paperNode = selectedNode(doc, paperTask);
    record(Boolean(paperNode), `${width}/${scale}: viewer Paper node is missing`, messages);
    paperNode?.click();
    await waitFor(() => currentURL(iframe)?.searchParams.get("task") === paperTask &&
      currentURL(iframe)?.searchParams.get("mode") === "branch",
    `${width}/${scale} selected Paper graph task`);
    await paint(win);
    doc = iframe.contentDocument;
    const currentPlot = doc.querySelector("#branch-plot");
    record(normalizedText(doc.querySelector("#branch-selection")).includes("#126") &&
      normalizedText(doc.querySelector("#branch-selection")).includes("Simの結果を反映"),
    `${width}/${scale}: selecting a graph node did not update its compact preview`, messages);
    const paperOpen = doc.querySelector("#open-task"), paperGraphURL = currentURL(iframe);
    const paperGraphPosition = currentPlot ? {left: currentPlot.scrollLeft, top: currentPlot.scrollTop, y: win.scrollY} : null;
    record(Boolean(paperOpen?.localName === "a" && visible(paperOpen)),
      `${width}/${scale}: selected Paper task has no single detail link`, messages);
    if (paperOpen?.href) {
      const paperTaskURL = new URL(paperOpen.href, win.location.href);
      checkQuery(paperTaskURL, {view: "overview", mode: "task", project: "viewer", task: paperTask},
        `${width}/${scale} Paper task link`, messages);
      doc = await followLink(iframe, paperOpen, "task", `${width}/${scale} Paper task link`, messages) || doc;
      record(visible(doc.querySelector("#task-detail")) &&
        normalizedText(doc.querySelector("#page-name")).includes("#126"),
      `${width}/${scale}: Paper did not open its Overview-owned task detail`, messages);
      await waitForHistory(iframe, "back", paperGraphURL, "overview", `${width}/${scale} Back to Paper graph`, messages);
      doc = iframe.contentDocument;
      const restoredPlot = doc.querySelector("#branch-plot");
      record(Boolean(selectedNode(doc, paperTask)?.getAttribute("aria-pressed") === "true" && paperGraphPosition &&
        restoredPlot?.scrollLeft === paperGraphPosition.left && restoredPlot?.scrollTop === paperGraphPosition.top &&
        win.scrollY === paperGraphPosition.y),
      `${width}/${scale}: Back did not restore the selected Paper graph and position`, messages);
    }

    doc = await followLink(iframe, doc.querySelector('#nav [data-page="agents"]'), "agents",
      `${width}/${scale} global project agents`, messages) || doc;
    url = currentURL(iframe);
    checkQuery(url, {view: "agents", project: "viewer"}, `${width}/${scale} global project agents`, messages);
    checkOmitted(url, ["scope"], `${width}/${scale} global project agents`, messages);
    record(agentGroups(doc).length > 0 && agentGroups(doc).every(group => viewerTasks.has(group.dataset.taskId)),
      `${width}/${scale}: global agents did not show the selected project's agent groups`, messages);
    const agentsSourceURL = currentURL(iframe);
    const agentTaskLink = doc.querySelector(`#agent-map [data-task-id="${CSS.escape(simTask)}"] [data-focus-task]`);
    record(Boolean(agentTaskLink && visible(agentTaskLink)),
      `${width}/${scale}: project agent map has no task-detail control`, messages);
    if (agentTaskLink) {
      agentTaskLink.click();
      await waitForRoute(iframe, makeURL("./index.html", {
        view: "overview", mode: "task", project: "viewer", task: simTask,
      }), "task", `${width}/${scale} agent task link`, messages);
      doc = iframe.contentDocument;
      record(visible(doc.querySelector("#task-detail")),
        `${width}/${scale}: agent task link did not open Overview detail`, messages);
      const source = doc.querySelector("#task-back");
      record(Boolean(source?.href && new URL(source.href, doc.URL).searchParams.get("view") === "agents"),
        `${width}/${scale}: agent task detail did not expose its source`, messages);
      await waitForHistory(iframe, "back", agentsSourceURL, "agents",
        `${width}/${scale} Back to project agents`, messages);
      doc = iframe.contentDocument;
      record(doc.activeElement?.dataset.focusTask === simTask,
        `${width}/${scale}: Back did not focus the originating agent task control`, messages);
    }

    doc = await followLink(iframe, doc.querySelector('#secondary-nav [data-page="history"]'), "history",
      `${width}/${scale} history route`, messages) || doc;
    url = currentURL(iframe);
    checkQuery(url, {view: "history", project: "viewer"}, `${width}/${scale} history route`, messages);
    checkOmitted(url, ["scope"], `${width}/${scale} history route`, messages);
    record(doc.querySelectorAll("#review-list .history-row").length > 0,
      `${width}/${scale}: project history has no review rows`, messages);
    const viewerHistoryRows = [...doc.querySelectorAll("#review-list .history-row[data-task-id]")];
    record(viewerHistoryRows.length === viewerTasks.size && viewerHistoryRows.every(row => viewerTasks.has(row.dataset.taskId)),
      `${width}/${scale}: PR/CI history escaped the selected project or omitted a current target`, messages);
    const viewerRow = (taskId, options, label) => checkCurrentCIHistory(doc, taskId, options,
      `${width}/${scale} ${label}`, messages);
    const viewCI = viewerRow("VIEW-012", {repository:"record-viewer", pr:122, status:"success", attempt:1}, "VIEW-012 current CI");
    record(/skipped|skip|スキップ/i.test(normalizedText(viewCI.primary)),
      `${width}/${scale}: skipped current job was hidden from VIEW-012`, messages);
    const simCI = viewerRow(simTask, {repository:"Sim", pr:122, status:"unknown", attempt:1}, "Sim #122 current CI");
    const deviceCI = viewerRow(deviceTask, {repository:"Device", pr:122, status:"success", attempt:1}, "Device #122 current CI");
    record(!normalizedText(simCI.primary).includes("Device") && !normalizedText(deviceCI.primary).includes("Sim"),
      `${width}/${scale}: duplicate PR #122 evidence crossed repository boundaries`, messages);
    const paperCI = viewerRow(paperTask, {repository:"Paper", pr:126, status:"required", attempt:null}, "Paper #126 current CI");
    record(/missing|必須|不足|未実行|未確認/i.test(normalizedText(paperCI.primary)),
      `${width}/${scale}: required missing CI job is not visible`, messages);
    const agentsURL = makeURL("./index.html", {project: "viewer", view: "agents"});
    await waitForHistory(iframe, "back", agentsURL, "agents", `${width}/${scale} browser Back from history`, messages);
    doc = iframe.contentDocument;
    const historyURL = makeURL("./index.html", {project: "viewer", view: "history"});
    await waitForHistory(iframe, "forward", historyURL, "history", `${width}/${scale} browser Forward to history`, messages);

    const historyDirect = makeURL("./index.html", {view: "history", project: "viewer"});
    doc = await loadDirect(iframe, historyDirect, scale, `${width}/${scale} direct project history`);
    checkQuery(currentURL(iframe), {view: "history", project: "viewer"}, `${width}/${scale} direct project history`, messages);
    checkOmitted(currentURL(iframe), ["task", "scope"], `${width}/${scale} direct project history`, messages);
    assertPage(doc, "history", `${width}/${scale} direct project history`, messages);
    await reloadFrame(iframe, scale, `${width}/${scale} direct history`);
    doc = iframe.contentDocument;
    assertPage(doc, "history", `${width}/${scale} reloaded project history`, messages);

    const hubHistory = makeURL("./index.html", {view: "history", project: "hub"});
    doc = await loadDirect(iframe, hubHistory, scale, `${width}/${scale} direct Hub CI history`);
    const hub024CI = checkCurrentCIHistory(doc, "HUB-024", {
      repository:"project-overview", pr:24, status:"running", attempt:1,
    }, `${width}/${scale} HUB-024 current attempt`, messages);
    record(normalizedText(hub024CI.old).includes("success"),
      `${width}/${scale}: earlier successful attempts are missing from collapsed observations`, messages);
    const hub026CI = checkCurrentCIHistory(doc, "HUB-026", {
      repository:"project-overview", pr:26, status:"excluded", attempt:null, observations:false,
    }, `${width}/${scale} HUB-026 current-only CI`, messages);
    record(Boolean(hub026CI.primary), `${width}/${scale}: current CI without legacy observations was omitted`, messages);

    const bareDefault = new URL("./index.html", location.href);
    doc = await loadDirect(iframe, bareDefault, scale, `${width}/${scale} bare default after stored history`);
    assertPage(doc, "overview", `${width}/${scale} bare default after stored history`, messages);
    checkOmitted(currentURL(iframe), ["view", "mode", "project", "task", "scope"],
      `${width}/${scale} bare default after stored history`, messages);
    record(iframe.contentWindow.scrollY === 0, `${width}/${scale}: bare default inherited a previous scroll position`, messages);

    const directSimTask = makeURL("./index.html", {
      view: "overview", mode: "task", project: "viewer", task: simTask,
    });
    doc = await loadDirect(iframe, directSimTask, scale, `${width}/${scale} direct Sim task`);
    assertPage(doc, "task", `${width}/${scale} direct Sim task`, messages);
    checkQuery(currentURL(iframe), {view: "overview", mode: "task", project: "viewer", task: simTask},
      `${width}/${scale} direct Sim task`, messages);
    record(doc.activeElement?.id === "page-name",
      `${width}/${scale}: direct task deep link did not focus its heading`, messages);
    record(visible(doc.querySelector("#task-context")) && normalizedText(doc.querySelector("#task-context")).includes("Sim") &&
      normalizedText(doc.querySelector("#full-path")).length > 0,
      `${width}/${scale}: Sim detail does not retain repository identity and related tasks`, messages);

    const related = doc.querySelector(`#full-path [data-focus-task="${CSS.escape(deviceTask)}"]`);
    record(Boolean(related && visible(related)), `${width}/${scale}: related Device #122 task is missing`, messages);
    if (related) {
      related.click();
      await waitForRoute(iframe, makeURL("./index.html", {
        view: "overview", mode: "task", project: "viewer", task: deviceTask,
      }), "task", `${width}/${scale} related Device task`, messages);
      doc = iframe.contentDocument;
      record(normalizedText(doc.querySelector("#page-name")).includes("#122") &&
        normalizedText(doc.querySelector("#page-name")).includes("別環境の実行を確認") &&
        normalizedText(doc.querySelector("#task-context")).includes("Device"),
      `${width}/${scale}: related task did not preserve the distinct Device #122 identity`, messages);
      await waitForHistory(iframe, "back", directSimTask, "task", `${width}/${scale} Back from related task`, messages);
      doc = iframe.contentDocument;
      record(doc.querySelector("#page-name")?.textContent.includes("Codex作業の引継ぎ"),
        `${width}/${scale}: Back from related task did not restore the source detail`, messages);
    }

    const simReview = await followTaskReview(iframe, simTask, "repo:viewer:sim", "Sim", scale,
      `${width}/${scale} Sim #122`, messages);
    const directDeviceTask = makeURL("./index.html", {
      view: "overview", mode: "task", project: "viewer", task: deviceTask,
    });
    doc = await loadDirect(iframe, directDeviceTask, scale, `${width}/${scale} direct Device task`);
    record(normalizedText(doc.querySelector("#page-name")).includes("別環境の実行を確認") &&
      normalizedText(doc.querySelector("#task-context")).includes("Device"),
    `${width}/${scale}: direct Device detail was confused with Sim #122`, messages);
    const deviceReview = await followTaskReview(iframe, deviceTask, "repo:viewer:device", "Device", scale,
      `${width}/${scale} Device #122`, messages);
    record(Boolean(simReview && deviceReview && simReview.repository !== deviceReview.repository),
      `${width}/${scale}: duplicate PR #122 review routes share repository identity`, messages);

    const legacyTaskProgress = makeURL("./index.html", {
      view: "progress", project: "viewer", task: simTask, scope: "task",
    });
    doc = await loadDirect(iframe, legacyTaskProgress, scale, `${width}/${scale} legacy task progress`, directSimTask);
    assertPage(doc, "task", `${width}/${scale} legacy task progress`, messages);
    checkOmitted(currentURL(iframe), ["scope"], `${width}/${scale} legacy task progress`, messages);
    const legacyTaskAgents = makeURL("./index.html", {
      view: "agents", project: "viewer", task: paperTask, scope: "task",
    });
    const directPaperTask = makeURL("./index.html", {
      view: "overview", mode: "task", project: "viewer", task: paperTask,
    });
    doc = await loadDirect(iframe, legacyTaskAgents, scale, `${width}/${scale} legacy task agents`, directPaperTask);
    assertPage(doc, "task", `${width}/${scale} legacy task agents`, messages);
    checkOmitted(currentURL(iframe), ["scope"], `${width}/${scale} legacy task agents`, messages);
    await reloadFrame(iframe, scale, `${width}/${scale} legacy task agents`);
    assertPage(iframe.contentDocument, "task", `${width}/${scale} reloaded legacy task agents`, messages);

    const legacyRelations = makeURL("./index.html", {view: "relations", project: "viewer", task: "VIEW-012"});
    const directViewerTask = makeURL("./index.html", {
      view: "overview", mode: "task", project: "viewer", task: "VIEW-012",
    });
    doc = await loadDirect(iframe, legacyRelations, scale, `${width}/${scale} legacy relations`, directViewerTask);
    assertPage(doc, "task", `${width}/${scale} legacy relations`, messages);
    record(visible(doc.querySelector("#full-path")) && normalizedText(doc.querySelector("#full-path")).length > 0,
      `${width}/${scale}: legacy relations did not open task detail`, messages);

    const legacyBranch = makeURL("./index.html", {view: "progress", mode: "branch", project: "viewer", task: simTask});
    const canonicalBranch = makeURL("./index.html", {view: "overview", mode: "branch", project: "viewer", task: simTask});
    doc = await loadDirect(iframe, legacyBranch, scale, `${width}/${scale} legacy branch route`, canonicalBranch);
    record(visible(doc.querySelector("#branch-view")) &&
      doc.querySelector('#nav [data-page="overview"]')?.getAttribute("aria-current") === "page" &&
      selectedNode(doc, simTask)?.getAttribute("aria-pressed") === "true",
      `${width}/${scale}: legacy progress/branch URL did not open the overview graph`, messages);
    await reloadFrame(iframe, scale, `${width}/${scale} legacy branch`);
    record(visible(iframe.contentDocument.querySelector("#branch-view")) &&
      selectedNode(iframe.contentDocument, simTask)?.getAttribute("aria-pressed") === "true",
      `${width}/${scale}: reload lost the legacy branch route`, messages);

    checkNoExternalResources(iframe, `${width}/${scale} final`, messages);
    checkGeometry(iframe, width, scale, `${width}/${scale} final`, messages, measurement);
    await checkDependencyDetail(iframe, width, scale, messages);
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
    "default overview graph, project task list, and single-task detail route",
    "mobile row anchors, collapsed summary, actual source URL, and Back/Forward position",
    "focused-task related controls and exact PR/CI history, including missing records",
    "repository-specific Sim and Device #122 details and review returns",
    "project-scoped progress, agents, and history; legacy task and relations routes",
    "200% reflow, selected-node focus, and branch plot geometry",
  ],
  cases,
  measurements,
  failures,
}, null, 2);
