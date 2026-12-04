import {htmlIfChanged, updatePanel} from "./ui/panel.mjs";
import {createBranchDiagram} from "./ui/branch-diagram.mjs";
import {projects, repositories, tasks, edges, demoFrame} from "./demo.mjs";
import {prepareFrame, readTask} from "./application/progress.mjs";
import {mapLocation, readMapRoute, hasTaskFilter, pageNames} from "./application/map-route.mjs";
import {reviewLocation, reviewRoute} from "./application/review-route.mjs";
import {icon, time, rowHTML, rowLabel, summaryHTML, pathHTML, historyHTML, agentMapHTML} from "./views.mjs";

const rank = {active:0, approval:1, waiting:1, stale:2, unknown:3};
const initial = prepareFrame(demoFrame(0), tasks);
const initialRank = task => rank[readTask(initial, task).activity.kind];
const displayOrder = [...tasks].sort((a,b) => initialRank(a) - initialRank(b));
const repos = new Map(repositories.map(repo => [repo.id, repo]));
const projectNames = new Map(projects.map(project => [project.id, project.name]));
const catalog = {edges, byId:new Map(tasks.map(task => [task.id, task])), repos};

export function mount(doc, win) {
  const el = id => doc.getElementById(id);
  const readLocation = () => readMapRoute(new URLSearchParams(win.location.search), displayOrder, projects);
  let route = readLocation();
  const href = (destination = route) =>
    mapLocation(destination.task, destination.project, destination.view, destination.mode, destination.scope);
  const navLinks = new Map();
  let scoped = [];
  let visibleTasks = [];
  let buttons = [];
  let diagram;
  let diagramScope;
  const remembered = new Map();
  const overviewPositions = new Map();
  const entryPositions = new Map();
  let entryId = win.history.state?.hubEntry ?? 0;
  let lastEntryId = entryId;
  let leavingForReview;
  let elapsed = 0;
  let playingFrom = win.performance.now();
  let timer;
  let frame = initial;
  let displayedBucket = 0;
  function seconds() {
    const running = playingFrom === null ? 0 : (win.performance.now() - playingFrom) / 1000;
    return Math.floor(elapsed + running);
  }

  function setOptions(select, pairs) {
    select.replaceChildren(...pairs.map(([value, label]) => {
      const option = doc.createElement("option");
      option.value = value;
      option.textContent = label;
      return option;
    }));
  }

  function updateReviewLink(link, task) {
    const review = task && reviewRoute(task, readTask(frame, task).review);
    link.hidden = !review;
    if (!review) {
      link.removeAttribute("href");
      return;
    }
    const pr = (repos.get(review.repositoryId)?.name || review.repositoryId) + " #" + review.prNumber;
    link.setAttribute("href", reviewLocation(review, task.id, route.project, route.view, route.mode, route.scope));
    link.textContent = review.fixture ? pr + " を模擬レビュー" : pr + " の模擬レビュー案内";
  }

  function update(clockTick = false) {
    const elapsedSeconds = seconds();
    const bucket = Math.floor(elapsedSeconds / 5) * 5;
    const frameChanged = bucket !== displayedBucket;
    if (frameChanged) {
      frame = prepareFrame(demoFrame(bucket), tasks);
      displayedBucket = bucket;
    }
    const selected = catalog.byId.get(route.task);
    const clockTime = initial.now + elapsedSeconds * 1000;
    el("clock-time").textContent = time(clockTime);
    el("clock-time").dateTime = new Date(clockTime).toISOString();
    if (clockTick && !frameChanged) return;
    if (route.view === "overview") {
      diagram ??= createBranchDiagram(el("branch-plot"), id => go({...route, task:id}, "node"));
      if (diagramScope !== scoped) {
        diagram.setGraph(catalog, scoped);
        diagramScope = scoped;
      }
      diagram.update(frame, route.task);
      el("branch-selection").textContent = selected ? "選択中 · " + selected.code + " " + selected.title : "選択中のタスク";
      updatePanel(el("branch-detail"), pathHTML(selected, frame, catalog));
      updateReviewLink(el("branch-review"), selected);
    } else if (route.view === "progress") {
      htmlIfChanged(el("summary"), summaryHTML(visibleTasks, frame));
      for (const [index, task] of visibleTasks.entries()) {
        const button = buttons[index];
        button.setAttribute("aria-pressed", String(task.id === route.task));
        button.setAttribute("aria-label", rowLabel(task, frame, catalog));
        htmlIfChanged(button, rowHTML(task, frame, repos.get(task.repositoryId)?.name, route.project === "*" ? projectNames.get(task.projectId) : ""));
      }
      updatePanel(el("preview"), pathHTML(selected, frame, catalog, true));
      updateReviewLink(el("preview-review"), selected);
    } else if (route.view === "relations") {
      updateReviewLink(el("selected-review"), selected);
      updatePanel(el("full-path"), pathHTML(selected, frame, catalog));
    } else if (route.view === "agents") {
      updatePanel(el("agent-map"), agentMapHTML(visibleTasks, frame, catalog));
    } else {
      const history = historyHTML(scoped, frame, repos);
      el("history-count").textContent = history.count + " 件";
      updatePanel(el("review-list"), history.html);
    }
  }

  function destination(view, scope = "project") {
    const mode = view === "overview" ? "branch" : view === "progress" ? "list" : route.mode;
    return {...route, view, mode, scope};
  }

  function connect(link, target, focus) {
    link.addEventListener("click", event => {
      if (event.defaultPrevented || (event.button != null && event.button !== 0) ||
          event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
      event.preventDefault();
      go(target(), focus, link.id);
    });
  }

  function buildRows() {
    buttons = visibleTasks.map(task => {
      const button = doc.createElement("button");
      button.type = "button";
      button.className = "editorial-row";
      button.dataset.task = task.id;
      button.dataset.focusKey = "task-row:" + task.id;
      button.addEventListener("click", () => {
        const mobile = win.matchMedia("(max-width: 47.99rem)").matches;
        go({...destination(mobile ? "relations" : "progress", mobile ? "project" : route.scope), task:task.id},
          mobile ? "heading" : "row");
      });
      return button;
    });
    el("task-list").replaceChildren(...buttons);
    el("task-count").textContent = visibleTasks.length + " 件";
    const names = [...new Set(visibleTasks.map(task => repos.get(task.repositoryId)?.name || task.repositoryId))];
    el("list-repo").textContent = names.join(" · ");
    el("list-repo").title = names.join(" · ");
  }

  function render(previous) {
    const {project, task, view, scope} = route;
    const selected = catalog.byId.get(task);
    if (project !== previous?.project) {
      scoped = displayOrder.filter(item => project === "*" || item.projectId === project);
      setOptions(el("path-task"), scoped.map(item => [item.id,
        (repos.get(item.repositoryId)?.name || item.repositoryId) + " / " + item.code + " · " + item.title]));
    }
    if (task !== previous?.task || project !== previous?.project) {
      el("full-path").scrollTop = 0;
      el("branch-detail").scrollTop = 0;
    }
    if (scope !== previous?.scope || project !== previous?.project || (scope === "task" && task !== previous.task)) {
      visibleTasks = scope === "task" ? scoped.filter(item => item.id === task) : scoped;
      buildRows();
    }
    remembered.set(project, task);
    el("project").value = project;
    el("path-task").value = task ?? "";
    const overview = view === "overview";
    const list = view === "progress";
    el("progress").hidden = !overview && !list;
    el("branch-view").hidden = !overview;
    el("list-view").hidden = !list;
    el("summary").hidden = !list;
    el("scope-control").hidden = !hasTaskFilter(view);
    el("detail-scope").value = scope;
    el("scope-task-option").textContent = selected ? "選択中 · " + selected.code : "選択中のタスク";
    el("scope-task-option").disabled = !selected;
    el("scope-selection").hidden = scope !== "task" || !selected;
    el("scope-selection").textContent = selected ? (repos.get(selected.repositoryId)?.name || selected.repositoryId) +
      " / " + selected.code + " · " + selected.title : "";
    for (const page of ["agents", "relations", "history"]) el(page).hidden = page !== view;
    for (const [page, link] of navLinks) {
      link.setAttribute("href", href(destination(page)));
      if (page === view) link.setAttribute("aria-current", "page");
      else link.removeAttribute("aria-current");
    }
    for (const page of ["progress", "agents"]) {
      const link = el("task-" + page);
      link.hidden = !selected;
      if (selected) link.setAttribute("href", href(destination(page, "task")));
      else link.removeAttribute("href");
    }
    el("overview-context").textContent = (projectNames.get(project) ?? "すべてのプロジェクト") + " · タスク " + scoped.length + " 件";
    el("page-name").textContent = pageNames[view];
    doc.title = pageNames[view] + " · Xpotato Hub";
    update();
  }

  const reviewLinks = {overview:"branch-review", progress:"preview-review", relations:"selected-review"};
  const selectedRow = () => buttons.find(button => button.dataset.task === route.task);
  function position(focusId = doc.activeElement?.id) {
    const plot = el("branch-plot");
    return {route:href(), y:win.scrollY, left:plot.scrollLeft, top:plot.scrollTop,
      zoom:route.view === "overview" ? diagram?.zoomState() : undefined,
      detail:el("branch-detail").scrollTop, path:el("full-path").scrollTop, focusId,
      focusKey:doc.activeElement?.dataset?.focusKey};
  }

  function rememberPosition(snapshot) {
    entryPositions.set(entryId, snapshot);
    if (route.view === "overview") overviewPositions.set(href(), snapshot);
  }

  // Back/Forward snapshots are per history entry. Only an explicit review
  // return may consult the tab-local copy after a cross-document navigation.
  function saveEntry(focusId) {
    const snapshot = position(focusId);
    rememberPosition(snapshot);
    win.history.replaceState({hubEntry:entryId, position:snapshot}, "");
    return snapshot;
  }

  function focusReview() {
    const link = el(reviewLinks[route.view]);
    const compactList = route.view === "progress" && win.matchMedia("(max-width: 47.99rem)").matches;
    const target = compactList ? selectedRow() : link && !link.hidden ? link : el("page-name");
    target?.focus({preventScroll:true});
  }

  function place(intent, snapshot) {
    const overview = route.view === "overview";
    const inPlot = overview && route.task;
    if (snapshot?.route !== href()) snapshot = null;
    const reviewId = reviewLinks[route.view];
    const backToAction = intent === "history" && ["task-agents", "task-progress"].includes(snapshot?.focusId);
    if (snapshot && overview) {
      const focusPlot = !backToAction && intent !== "review" && snapshot.focusId !== reviewId;
      diagram.restorePosition(route.task, snapshot.left, snapshot.top, focusPlot, snapshot.zoom);
      el("branch-detail").scrollTop = snapshot.detail;
    }
    if (intent === "review" || (reviewId && snapshot?.focusId === reviewId)) {
      if (inPlot && !snapshot) diagram.reveal(route.task);
      focusReview();
    } else if (intent === "project" || intent === "scope" || intent === "picker") {
      el({project:"project", scope:"detail-scope", picker:"path-task"}[intent]).focus({preventScroll:true});
    } else if (backToAction) {
      el(snapshot.focusId).focus({preventScroll:true});
    } else if (inPlot && intent !== "initial") {
      if (!snapshot) diagram.reveal(route.task, true);
    } else if (intent === "row" || (route.view === "progress" && intent === "deep")) {
      selectedRow()?.focus({preventScroll:true});
    } else if (intent === "dependency") {
      (el("full-path").querySelector(".selected-node") || el("page-name")).focus({preventScroll:true});
    } else if (intent !== "initial") {
      const panel = el(overview ? "branch-view" : route.view === "progress" ? "list-view" : route.view);
      const keyed = snapshot?.focusKey && Array.from(panel.querySelectorAll("[data-focus-key]"))
        .find(item => item.dataset.focusKey === snapshot.focusKey);
      const target = keyed || (snapshot?.focusId && el(snapshot.focusId));
      (target || el("page-name")).focus({preventScroll:true});
      if (target && doc.activeElement !== target) el("page-name").focus({preventScroll:true});
    }
    if (snapshot) {
      if (route.view === "relations") el("full-path").scrollTop = snapshot.path;
      win.scrollTo(0, snapshot.y);
    } else if (intent === "review" || (intent === "deep" && route.view === "progress")) {
      doc.activeElement?.scrollIntoView?.({block:"nearest"});
    } else if (intent === "heading" || intent === "overview" || intent === "dependency") {
      win.scrollTo(0, 0);
    }
  }

  function go(next, intent, originId) {
    const address = href(next);
    if (address === href()) {
      if (!win.location.search) win.history.replaceState({hubEntry:entryId}, "", address);
      place(intent);
      return;
    }
    saveEntry(originId || undefined);
    const previous = route;
    entryId = ++lastEntryId;
    win.history.pushState({hubEntry:entryId}, "", address);
    route = next;
    render(previous);
    // Revisit the exact overview the user left, including a deliberately
    // panned plot. A different selection gets its own reveal.
    const snapshot = intent === "overview" ? overviewPositions.get(address) : null;
    place(intent, snapshot);
  }

  function followTask(event) {
    const id = event.target.closest?.("[data-focus-task]")?.dataset.focusTask;
    const selected = catalog.byId.get(id);
    if (!selected) return;
    const project = route.project === "*" ? "*" : selected.projectId;
    const branch = event.currentTarget === el("branch-detail");
    go({...destination(branch ? "overview" : "relations"), project, task:id}, branch ? "node" : "dependency");
    if (branch) doc.activeElement?.scrollIntoView?.({block:"nearest", inline:"nearest"});
  }
  for (const id of ["full-path", "preview", "agent-map", "review-list", "branch-detail"]) el(id).addEventListener("click", followTask);

  for (const [page, label] of Object.entries(pageNames)) {
    const link = doc.createElement("a");
    link.dataset.page = page;
    const primary = ["overview", "progress", "agents"].includes(page);
    link.innerHTML = (primary ? icon(page === "overview" ? "relations" : page) : "") + label;
    connect(link, () => destination(page), page === "overview" ? "overview" : "heading");
    el(primary ? "nav" : "secondary-nav").append(link);
    navLinks.set(page, link);
  }
  for (const page of ["progress", "agents"]) connect(el("task-" + page), () => destination(page, "task"), "heading");
  setOptions(el("project"), [...projects.map(p => [p.id, p.name]), ["*", "すべてのプロジェクト"]]);
  el("project").addEventListener("change", () => {
    const project = el("project").value;
    const candidates = displayOrder.filter(task => project === "*" || task.projectId === project);
    const wanted = remembered.get(project) ?? route.task;
    const task = candidates.find(item => item.id === wanted) ?? candidates[0];
    go({...route, project, task:task?.id}, "project");
    if (route.view === "overview") {
      diagram.reveal(route.task);
      win.scrollTo(0, 0);
    }
  });
  el("detail-scope").addEventListener("change", () => go({...route, scope:el("detail-scope").value}, "scope"));
  el("path-task").addEventListener("change", () => go({...route, task:el("path-task").value}, "picker"));
  el("path-open").addEventListener("click", () => go(destination("relations"), "heading"));

  for (const id of Object.values(reviewLinks)) {
    el(id).addEventListener("click", event => {
      if (event.ctrlKey || event.metaKey || event.shiftKey || event.altKey || event.defaultPrevented) return;
      leavingForReview = id;
      const snapshot = saveEntry(id);
      try { win.sessionStorage.setItem("xpotato.review-origin", JSON.stringify(snapshot)); } catch { /* Storage is optional. */ }
    });
  }

  function restoreHistory() {
    rememberPosition(position());
    const previous = route;
    route = readLocation();
    entryId = win.history.state?.hubEntry ?? ++lastEntryId;
    lastEntryId = Math.max(lastEntryId, entryId);
    render(previous);
    if (focusFragment()) return;
    place("history", entryPositions.get(entryId) ?? win.history.state?.position);
  }
  function focusFragment() {
    const id = win.location.hash.slice(1);
    if (id !== "main" && !(id === "branch-selection" && route.view === "overview")) return false;
    el(id).focus();
    return true;
  }
  const pageHide = () => saveEntry(leavingForReview);
  function pageShow(event) {
    if (event.persisted && leavingForReview) place("review", win.history.state?.position);
    leavingForReview = undefined;
  }
  win.addEventListener("pagehide", pageHide);
  win.addEventListener("pageshow", pageShow);
  win.addEventListener("popstate", restoreHistory);

  function schedule() {
    win.clearInterval(timer);
    if (!doc.hidden && playingFrom !== null) timer = win.setInterval(() => update(true), 1000);
  }
  function visibility() {
    if (!doc.hidden) update();
    schedule();
  }
  const clockButton = el("clock-toggle");
  clockButton.innerHTML = icon("pause");
  clockButton.addEventListener("click", () => {
    if (playingFrom === null) {
      playingFrom = win.performance.now();
    } else {
      elapsed += (win.performance.now() - playingFrom) / 1000;
      playingFrom = null;
    }
    const paused = playingFrom === null;
    const label = paused ? "デモ時計を再開" : "デモ時計を一時停止";
    clockButton.setAttribute("aria-label", label);
    clockButton.title = label;
    clockButton.innerHTML = icon(paused ? "play" : "pause");
    el("clock-label").textContent = paused ? "デモ時刻 · 一時停止" : "デモ時刻";
    el("map-interval").textContent = paused ? "更新を一時停止中" : "5 秒ごとに更新";
    update();
    schedule();
  });
  clockButton.title = "デモ時計を一時停止";
  doc.addEventListener("visibilitychange", visibility);
  win.history.scrollRestoration = "manual";
  render();
  const saved = win.history.state?.position;
  const reviewId = reviewLinks[route.view];
  const returning = reviewId && win.location.hash === "#" + reviewId;
  let snapshot = saved;
  if (returning) {
    try { snapshot = JSON.parse(win.sessionStorage.getItem("xpotato.review-origin")); } catch { /* A direct return link still works. */ }
    win.history.replaceState({hubEntry:entryId}, "", href());
  } else {
    win.history.replaceState({hubEntry:entryId, position:saved}, "");
  }
  const taskLink = new URLSearchParams(win.location.search).has("task");
  if (!focusFragment()) place(returning ? "review" : saved ? "history" : taskLink ? "deep" : "initial", snapshot);
  schedule();
  return () => {
    win.removeEventListener("pagehide", pageHide);
    win.removeEventListener("pageshow", pageShow);
    win.removeEventListener("popstate", restoreHistory);
    diagram?.dispose();
    win.clearInterval(timer);
    doc.removeEventListener("visibilitychange", visibility);
  };
}

if (typeof document !== "undefined") mount(document, window);
