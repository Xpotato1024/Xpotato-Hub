import {htmlIfChanged, updatePanel} from "./ui/panel.mjs";
import {createBranchDiagram} from "./ui/branch-diagram.mjs";
import {historyPanel} from "./ui/history.mjs";
import {observeNavigation} from "./ui/navigation.mjs";
import {mountHubHeader} from "./ui/project-filter.mjs";
import {projectIds} from "./application/project-selection.mjs";
import {indexProjects} from "./domain/project-origin.mjs";
import {esc, isGitHubProject, projectNameHTML, projectNameText} from "./ui/project-label.mjs";
import {projects, repositories, tasks, edges, demoFrame} from "./demo.mjs";
import {prepareFrame, readTask} from "./application/progress.mjs";
import {mapLocation, readMapRoute, pageNames} from "./application/map-route.mjs";
import {reviewLocation, reviewRoute} from "./application/review-route.mjs";
import {icon, time, rowHTML, rowLabel, summaryHTML, taskDetailHTML, focusedTaskHTML, historyHTML, agentMapHTML} from "./views.mjs";

const rank = {active:0, approval:1, waiting:1, stale:2, unknown:3};
const initial = prepareFrame(demoFrame(0), tasks);
const initialRank = task => rank[readTask(initial, task).activity.kind];
const displayOrder = [...tasks].sort((a,b) => initialRank(a) - initialRank(b));
const repos = new Map(repositories.map(repo => [repo.id, repo]));
const projectsById = indexProjects(projects);
const catalog = {edges, byId:new Map(tasks.map(task => [task.id, task])), repos, projectsById};

async function readSyntheticHistory(request) {
  const {readDemoHistory} = await import("./adapters/history-demo.mjs");
  return readDemoHistory(request);
}

function enableLocalMenu(el, win, signal) {
  if (!win.location.pathname.startsWith("/project/")) return;
  const management = el("settings-management");
  win.fetch(management.href, {method:"HEAD", redirect:"error", signal}).then(response => {
    if (!signal.aborted && response.ok) {
      management.hidden = false;
      el("settings-management-unavailable").hidden = true;
    }
  }).catch(() => { /* The unavailable label also covers failed requests. */ });
}

export function mount(doc, win, {readHistory = readSyntheticHistory} = {}) {
  const el = id => doc.getElementById(id);
  const openTask = el("open-task");
  const navPage = el("nav-page");
  const readLocation = () => readMapRoute(new URLSearchParams(win.location.search), displayOrder, projects);
  let route = readLocation();
  const href = (destination = route) =>
    mapLocation(destination.task, destination.project, destination.view, destination.mode);
  const isGraph = () => route.mode === "branch" && route.project !== "";
  const isDetail = () => route.mode === "task";
  const navLinks = new Map();
  let scoped = [];
  let rows = [];
  let diagram;
  let diagramScope;
  const remembered = new Map();
  const overviewPositions = new Map();
  const entryPositions = new Map();
  let entryId = win.history.state?.hubEntry ?? 0;
  let lastEntryId = entryId;
  let source = win.history.state?.source;
  let leavingForReview;
  let elapsed = 0;
  let playingFrom = win.performance.now();
  let timer;
  let frame = initial;
  let displayedBucket = 0;
  const historyOptions = {
    read:readHistory, now:() => initial.now + seconds() * 1000, storage:() => win.localStorage,
    repoLabel:id => repos.get(id)?.name ?? id,
    taskLabel:id => {
      const task = catalog.byId.get(id);
      return task ? [repos.get(task.repositoryId)?.name, task.code].filter(Boolean).join(" / ") : id;
    },
  };
  const changes = historyPanel(doc, "project-changes", historyOptions);
  const taskEvents = historyPanel(doc, "task-events", historyOptions);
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
    link.setAttribute("href", reviewLocation(review, task.id, route.project));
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
    if (isGraph()) {
      diagram ??= createBranchDiagram(el("branch-plot"), id => go({...route, task:id}, "node"));
      if (diagramScope !== scoped) {
        diagram.setGraph(catalog, scoped);
        diagramScope = scoped;
      }
      diagram.update(frame, route.task);
      const identity = selected && [repos.get(selected.repositoryId)?.name, selected.code].filter(Boolean).join(" / ");
      el("branch-selection").textContent = selected ? identity + " · " + selected.title : "選択中のタスク";
      updatePanel(el("branch-detail"), focusedTaskHTML(selected, frame, catalog));
    } else if (isDetail()) {
      const repo = repos.get(selected.repositoryId)?.name || selected.repositoryId;
      const pr = readTask(frame, selected).review?.pr;
      htmlIfChanged(el("task-context"), [projectNameHTML(projectsById.get(selected.projectId)), esc(repo),
        pr && "PR " + esc(pr)].filter(Boolean).join(" / "));
      updateReviewLink(el("task-review"), selected);
      updatePanel(el("full-path"), taskDetailHTML(selected, frame, catalog));
    } else if (route.view === "progress") {
      htmlIfChanged(el("summary"), summaryHTML(scoped, frame));
      for (const [index, task] of scoped.entries()) {
        const row = rows[index];
        row.setAttribute("aria-label", rowLabel(task, frame, catalog));
        const project = projectsById.get(task.projectId);
        const showProject = !projectsById.has(route.project) || isGitHubProject(project);
        htmlIfChanged(row, rowHTML(task, frame, repos.get(task.repositoryId)?.name, showProject ? project : null));
      }
    } else if (route.view === "agents") {
      updatePanel(el("agent-map"), agentMapHTML(scoped, frame, catalog));
    } else {
      const history = historyHTML(scoped, frame, repos);
      el("history-count").textContent = history.count + " 件";
      updatePanel(el("review-list"), history.html);
    }
  }

  function destination(view) {
    return {...route, view, mode:view === "overview" ? "branch" : "list"};
  }

  function taskDestination(task = route.task) {
    return {...route, view:"overview", mode:"task", task};
  }

  function connect(link, activate) {
    link.addEventListener("click", event => {
      if (event.defaultPrevented || (event.button != null && event.button !== 0) ||
          event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
      event.preventDefault();
      activate();
    });
  }

  function buildRows() {
    rows = scoped.map(task => {
      const row = doc.createElement("a");
      row.className = "editorial-row";
      row.dataset.task = task.id;
      row.dataset.focusKey = "task-row:" + task.id;
      row.href = href(taskDestination(task.id));
      connect(row, () => go(taskDestination(task.id), "heading", row));
      return row;
    });
    el("task-list").replaceChildren(...rows);
    el("task-count").textContent = scoped.length + " 件";
    const names = [...new Set(scoped.map(task => repos.get(task.repositoryId)?.name || task.repositoryId))];
    el("list-repo").textContent = names.join(" · ");
    el("list-repo").title = names.join(" · ");
  }

  function render(previous) {
    const {project, task, view} = route;
    const selected = catalog.byId.get(task);
    const empty = project === "";
    if (project !== previous?.project) {
      const ids = projectIds(project, projects);
      scoped = displayOrder.filter(item => ids.includes(item.projectId));
      buildRows();
      const extra = empty ? [[project, "選択なし"]] : project.includes(",") ? [[project, "選択したプロジェクト"]] : [];
      setOptions(el("project"), [...projectOptions, ...extra]);
    }
    remembered.set(project, task);
    el("project").value = project;
    header.setProjects(projects, project);

    const graph = isGraph();
    const detail = isDetail();
    changes.select(graph && projectsById.has(project) ? project : null);
    taskEvents.select(detail ? selected.projectId : null, detail ? selected.id : null);
    const list = !empty && view === "progress";
    el("no-project-selection").hidden = !empty;
    el("progress").hidden = !graph && !list;
    el("branch-view").hidden = !graph;
    el("list-view").hidden = !list;
    el("task-breadcrumb").hidden = !detail;
    el("task-detail").hidden = !detail;
    el("agents").hidden = empty || view !== "agents";
    el("history").hidden = empty || view !== "history";
    for (const [page, link] of navLinks) {
      link.href = href(destination(page));
      if (page === view) link.setAttribute("aria-current", "page");
      else link.removeAttribute("aria-current");
    }
    navPage.value = view;

    openTask.hidden = !selected;
    if (selected) openTask.href = href(taskDestination());
    else openTask.removeAttribute("href");
    const scopeLabel = project === "*" ? "すべてのプロジェクト"
      : projectIds(project, projects).map(id => projectsById.get(id)?.name).filter(Boolean).join(" · ");
    el("overview-context").textContent = scopeLabel + " · タスク " + scoped.length + " 件";
    const heading = detail ? selected.code + " " + selected.title : pageNames[view];
    el("page-name").textContent = heading;
    doc.title = heading + (detail ? " · 概要" : "") + " · Xpotato Hub";
    if (detail) {
      el("task-code").textContent = selected.code;
      el("task-overview").href = href(destination("overview"));
      el("task-back").hidden = !source;
      if (source) {
        el("task-back").textContent = (source.route.view === "overview" ? "分岐図" : pageNames[source.route.view]) + "へ戻る";
        el("task-back").href = href(source.route);
      }
      if (task !== previous?.task) el("full-path").scrollTop = 0;
    }
    update();
  }

  const disclosurePanel = () => isDetail() ? el("full-path") : route.view === "agents" ? el("agent-map") : null;

  function position(origin = doc.activeElement) {
    const plot = el("branch-plot");
    return {route:href(), y:win.scrollY, left:plot.scrollLeft, top:plot.scrollTop,
      zoom:isGraph() ? diagram?.zoomState() : undefined,
      path:el("full-path").scrollTop, focusId:origin?.id, focusKey:origin?.dataset?.focusKey,
      zoomControl:origin?.dataset?.zoom,
      openDetails:Array.from(disclosurePanel()?.querySelectorAll("details[open]") ?? [], item => item.dataset.detailKey)};
  }

  function rememberPosition(snapshot) {
    entryPositions.set(entryId, snapshot);
    if (isGraph()) overviewPositions.set(href(), snapshot);
  }

  function saveEntry(origin) {
    const snapshot = position(origin);
    rememberPosition(snapshot);
    win.history.replaceState({hubEntry:entryId, position:snapshot, source}, "");
    return snapshot;
  }

  function place(intent, snapshot) {
    if (snapshot?.route !== href()) snapshot = null;
    if (snapshot?.openDetails) {
      for (const item of disclosurePanel()?.querySelectorAll("details[data-detail-key]") ?? []) {
        item.open = snapshot.openDetails.includes(item.dataset.detailKey);
      }
    }
    let target = null;
    if (snapshot?.focusKey) {
      target = Array.from(doc.querySelectorAll("[data-focus-key]")).find(item => item.dataset.focusKey === snapshot.focusKey);
    }
    if (!target && snapshot?.focusId) target = el(snapshot.focusId);
    if (!target && snapshot?.zoomControl && isGraph()) {
      target = el("branch-view").querySelector('[data-zoom="' + snapshot.zoomControl + '"]');
    }
    if (intent === "overview") target = null;
    if (intent === "review") target = el("task-review");
    if (intent === "project") target = el("project");
    if (intent === "filter") target = el("filter-toggle");
    if (isGraph()) {
      if (snapshot) {
        diagram.restorePosition(route.task, snapshot.left, snapshot.top, !target, snapshot.zoom);
      } else if (intent !== "initial") {
        diagram.reveal(route.task, !target);
      }
    } else if (!target && intent !== "initial") {
      const row = route.view === "progress" && intent === "deep" && rows.find(item => item.dataset.task === route.task);
      target = row || el("page-name");
    }
    if (target) {
      target.focus({preventScroll:true});
      if (doc.activeElement !== target) el("page-name").focus({preventScroll:true});
    }
    if (snapshot) {
      if (isDetail()) el("full-path").scrollTop = snapshot.path || 0;
      win.scrollTo(0, snapshot.y);
    } else if (intent === "review" || (intent === "deep" && route.view === "progress")) {
      target?.scrollIntoView?.({block:"nearest"});
    } else if (["heading", "overview", "project", "filter"].includes(intent)) {
      win.scrollTo(0, 0);
    }
  }

  function go(next, intent, origin, restore) {
    const address = href(next);
    if (address === href()) {
      if (!win.location.search) win.history.replaceState({hubEntry:entryId, source}, "", address);
      place(intent, restore);
      return;
    }
    const snapshot = saveEntry(origin);
    const previous = route;
    if (next.mode === "task") {
      // Carry the original list/map through a chain of related tasks.
      source = isDetail()
        ? source && {...source, steps:source.steps ? source.steps + 1 : 0}
        : {entry:entryId, route:previous, position:snapshot, steps:1};
    } else {
      source = undefined;
    }
    entryId = ++lastEntryId;
    win.history.pushState({hubEntry:entryId, source}, "", address);
    route = next;
    render(previous);
    place(intent, restore ?? (intent === "overview" ? overviewPositions.get(address) : null));
  }

  function followTask(event) {
    const button = event.target.closest?.("[data-focus-task]");
    const selected = catalog.byId.get(button?.dataset.focusTask);
    if (!selected || !projectIds(route.project, projects).includes(selected.projectId)) return;
    if (event.currentTarget === el("branch-detail")) {
      go({...destination("overview"), task:selected.id}, "node", button);
      return;
    }
    go(taskDestination(selected.id), "heading", button);
  }
  for (const id of ["branch-detail", "full-path", "agent-map"]) el(id).addEventListener("click", followTask);

  const pages = Object.entries(pageNames);
  for (const [page, label] of pages) {
    const link = doc.createElement("a");
    link.dataset.page = page;
    link.dataset.focusKey = "nav:" + page;
    const primary = page !== "history";
    link.innerHTML = (primary ? icon(page === "overview" ? "relations" : page) : "") + label;
    connect(link, () => go(destination(page), page === "overview" ? "overview" : "heading", link));
    el(primary ? "nav" : "secondary-nav").append(link);
    navLinks.set(page, link);
  }
  setOptions(navPage, pages);
  el("nav-go").addEventListener("click", event => {
    const page = navPage.value;
    go(destination(page), page === "overview" ? "overview" : "heading", event.currentTarget);
  });
  const projectOptions = [...projects.map(p => [p.id, projectNameText(p)]), ["*", "すべてのプロジェクト"]];
  const header = mountHubHeader(doc, {apply:project => changeProject(project, "filter", el("filter-toggle"))});
  const hasProjectDialog = typeof el("project-filter").showModal === "function";
  el("project-label").hidden = hasProjectDialog;
  el("project").hidden = hasProjectDialog;
  enableLocalMenu(el, win, header.signal);
  connect(openTask, () => {
    if (!openTask.hidden) go(taskDestination(), "heading", openTask);
  });
  connect(el("task-overview"), () => go(destination("overview"), "overview", el("task-overview")));
  connect(el("task-back"), () => {
    if (!source) return;
    if (source.steps) win.history.go(-source.steps);
    else go(source.route, "history", el("task-back"), source.position);
  });
  function changeProject(project, intent, origin) {
    const ids = projectIds(project, projects);
    const candidates = displayOrder.filter(task => ids.includes(task.projectId));
    const wanted = (intent === "filter" ? route.task : remembered.get(project)) ?? route.task;
    const task = candidates.find(item => item.id === wanted) ?? candidates[0];
    const keepDetail = intent === "filter" && isDetail() && task?.id === route.task;
    const page = keepDetail ? route : destination(route.view);
    go({...page, project, task:task?.id}, intent, origin);
  }
  el("project").addEventListener("change", () => changeProject(el("project").value, "project", el("project")));

  const reviewLink = el("task-review");
  reviewLink.addEventListener("click", event => {
    if (event.ctrlKey || event.metaKey || event.shiftKey || event.altKey || event.defaultPrevented) return;
    leavingForReview = true;
    const snapshot = saveEntry(reviewLink);
    // An explicit cross-document return is a fresh history entry. The source
    // remains a real link even when its old entry is no longer adjacent.
    try {
      win.sessionStorage.setItem("xpotato.review-origin", JSON.stringify({position:snapshot, source}));
    } catch { /* The return link carries the task identity on its own. */ }
  });

  function focusFragment() {
    const id = win.location.hash.slice(1);
    if (id !== "main" && !(id === "branch-selection" && isGraph())) return false;
    el(id).focus();
    return true;
  }
  function restoreHistory() {
    header.dismiss();
    rememberPosition(position());
    const previous = route;
    route = readLocation();
    const state = win.history.state;
    entryId = state?.hubEntry ?? ++lastEntryId;
    lastEntryId = Math.max(lastEntryId, entryId);
    // Native fragment links can add a same-document entry with no app state.
    // Keep its source link usable without assuming a history distance.
    source = !state && isDetail() && href(previous) === href() && source
      ? {...source, steps:0} : state?.source;
    // Forward may revisit a detail after the user panned its source graph.
    const latestSource = source?.steps && entryPositions.get(source.entry);
    if (latestSource && latestSource.route === href(source.route)) {
      source = {...source, position:latestSource};
    }
    render(previous);
    const snapshot = entryPositions.get(entryId) ?? state?.position;
    if (snapshot || !focusFragment()) place("history", snapshot);
  }
  const pageHide = () => {
    saveEntry(leavingForReview ? reviewLink : undefined);
    header.dismiss();
  };
  function pageShow(event) {
    if (event.persisted && leavingForReview) place("review", win.history.state?.position);
    leavingForReview = false;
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
  const query = new URLSearchParams(win.location.search);
  const returning = isDetail() && ["#task-review", "#selected-review", "#preview-review"].includes(win.location.hash);
  let snapshot = win.history.state?.position;
  if (returning) {
    try {
      const saved = JSON.parse(win.sessionStorage.getItem("xpotato.review-origin"));
      if (saved?.position?.route === href()) {
        snapshot = saved.position;
        source = saved.source && {...saved.source, steps:0};
        win.sessionStorage.removeItem("xpotato.review-origin");
      }
    } catch { /* A direct return link still works. */ }
  }
  // Replace retired URLs in place so Back never lands on a redirect entry.
  const legacy = query.has("scope") || query.get("view") === "relations" ||
    (query.get("view") === "progress" && query.get("mode") === "branch") ||
    (query.get("mode") === "task" && !isDetail());
  const address = returning ? href() : legacy ? href() + win.location.hash : undefined;
  win.history.replaceState({hubEntry:entryId, position:snapshot, source}, "", address);
  render();
  const stopNavigation = observeNavigation(doc, win);
  const initialIntent = isDetail() || query.has("task") ? "deep" : "initial";
  if (!focusFragment()) place(returning ? "review" : snapshot ? "history" : initialIntent, snapshot);
  schedule();
  return () => {
    header.dispose();
    stopNavigation?.();
    win.removeEventListener("pagehide", pageHide);
    win.removeEventListener("pageshow", pageShow);
    win.removeEventListener("popstate", restoreHistory);
    diagram?.dispose();
    changes.dispose();
    taskEvents.dispose();
    win.clearInterval(timer);
    doc.removeEventListener("visibilitychange", visibility);
  };
}

if (typeof document !== "undefined") mount(document, window);
