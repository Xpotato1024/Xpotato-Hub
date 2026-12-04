import {htmlIfChanged, updatePanel} from "./ui/panel.mjs";
import {createBranchDiagram} from "./ui/branch-diagram.mjs";
import {projects, repositories, tasks, edges, demoFrame} from "./demo.mjs";
import {prepareFrame, readTask} from "./application/progress.mjs";
import {mapLocation, reviewLocation, reviewRoute} from "./application/review-route.mjs";
import {icon, time, rowHTML, rowLabel, summaryHTML, pathHTML, historyHTML, agentMapHTML} from "./views.mjs";

const pages = {progress:"進捗", relations:"依存関係", agents:"エージェント", history:"履歴"};
const rank = {active:0, approval:1, waiting:1, stale:2, unknown:3};
const initial = prepareFrame(demoFrame(0), tasks);
const initialRank = task => rank[readTask(initial, task).activity.kind];
const displayOrder = [...tasks].sort((a,b) => initialRank(a) - initialRank(b));
const repos = new Map(repositories.map(repo => [repo.id, repo]));
const projectNames = new Map(projects.map(project => [project.id, project.name]));
const catalog = {edges, byId:new Map(tasks.map(task => [task.id, task])), repos};

export function mount(doc, win) {
  const el = id => doc.getElementById(id);
  const query = new URLSearchParams(win.location?.search);
  const requested = catalog.byId.get(query.get("task"));
  const restored = requested && [requested.projectId, "*"].includes(query.get("project"));
  let page = restored && query.get("view") === "relations" ? "relations" : "progress";
  let mode = restored && query.get("mode") === "branch" ? "branch" : "list";
  let projectId = restored ? query.get("project") : "hub";
  let selectedId = restored ? requested.id : undefined;
  let scoped = [];
  let buttons = [];
  let diagram;
  let diagramScope;
  const remembered = new Map();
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

  function updateReviewLink(link, task, view) {
    const route = task && reviewRoute(task, readTask(frame, task).review);
    link.hidden = !route;
    if (!route) {
      link.removeAttribute("href");
      return;
    }
    const pr = (repos.get(route.repositoryId)?.name || route.repositoryId) + " #" + route.prNumber;
    link.setAttribute("href", reviewLocation(route, task.id, projectId, view, mode));
    link.textContent = route.fixture ? pr + " を模擬レビュー" : pr + " の模擬レビュー案内";
  }

  function update(clockTick = false) {
    const elapsedSeconds = seconds();
    const bucket = Math.floor(elapsedSeconds / 5) * 5;
    const frameChanged = bucket !== displayedBucket;
    if (frameChanged) {
      frame = prepareFrame(demoFrame(bucket), tasks);
      displayedBucket = bucket;
    }
    const selected = catalog.byId.get(selectedId);
    const clockTime = initial.now + elapsedSeconds * 1000;
    el("clock-time").textContent = time(clockTime);
    el("clock-time").dateTime = new Date(clockTime).toISOString();
    if (clockTick && !frameChanged) return;
    if (page === "progress") {
      if (mode === "branch") {
        diagram ??= createBranchDiagram(el("branch-plot"), id => {
          selectTask(id);
          update();
        });
        if (diagramScope !== scoped) {
          diagram.setGraph(catalog, scoped);
          diagramScope = scoped;
        }
        diagram.update(frame, selectedId);
        el("branch-selection").textContent = selected ? "選択中 · " + selected.code + " " + selected.title : "選択中のタスク";
        updatePanel(el("branch-detail"), pathHTML(selected, frame, catalog));
        updateReviewLink(el("branch-review"), selected, page);
        return;
      }
      htmlIfChanged(el("summary"), summaryHTML(scoped, frame));
      for (const [index, task] of scoped.entries()) {
        const button = buttons[index];
        button.setAttribute("aria-pressed", String(task.id === selectedId));
        button.setAttribute("aria-label", rowLabel(task, frame, catalog));
        htmlIfChanged(button, rowHTML(task, frame, repos.get(task.repositoryId)?.name, projectId === "*" ? projectNames.get(task.projectId) : ""));
      }
      updatePanel(el("preview"), pathHTML(selected, frame, catalog, true));
      updateReviewLink(el("preview-review"), selected, page);
    } else if (page === "relations") {
      updateReviewLink(el("selected-review"), selected, page);
      updatePanel(el("full-path"), pathHTML(selected, frame, catalog));
    } else if (page === "agents") {
      updatePanel(el("agent-map"), agentMapHTML(scoped, frame, catalog));
    } else {
      const history = historyHTML(scoped, frame, repos);
      el("history-count").textContent = history.count + " 件";
      updatePanel(el("review-list"), history.html);
    }
  }

  function navigate(next, moveFocus = false) {
    page = next;
    for (const key of Object.keys(pages)) {
      el(key).hidden = key !== next;
      const tab = navButtons.get(key);
      if (key === next) tab.setAttribute("aria-current", "page");
      else tab.removeAttribute("aria-current");
    }
    el("page-name").textContent = pages[page];
    doc.title = pages[page] + " · Xpotato Hub";
    update();
    if (page === "progress" && mode === "branch") diagram.reveal(selectedId);
    if (moveFocus) el("page-name").focus();
  }

  function selectTask(id) {
    if (id !== selectedId) {
      el("full-path").scrollTop = 0;
      el("branch-detail").scrollTop = 0;
    }
    selectedId = id;
    remembered.set(projectId, id);
    el("path-task").value = id;
  }

  function followTask(event) {
    const id = event.target.closest?.("[data-focus-task]")?.dataset.focusTask;
    if (!id || !catalog.byId.has(id)) return;
    if (!scoped.some(task => task.id === id)) {
      projectId = catalog.byId.get(id).projectId;
      el("project").value = projectId;
      selectProject();
    }
    selectTask(id);
    if (event.currentTarget === el("branch-detail")) {
      update();
      diagram.reveal(id, true);
      return;
    }
    navigate("relations");
    const target = el("full-path").querySelector(".selected-node");
    (target || el("page-name")).focus();
  }
  for (const id of ["full-path", "preview", "agent-map", "review-list", "branch-detail"]) el(id).addEventListener("click", followTask);

  function showMode() {
    el("summary").hidden = mode === "branch";
    for (const kind of ["list", "branch"]) {
      el(kind + "-view").hidden = mode !== kind;
      el("mode-" + kind).setAttribute("aria-pressed", String(mode === kind));
    }
  }
  for (const kind of ["list", "branch"]) {
    el("mode-" + kind).addEventListener("click", () => {
      mode = kind;
      showMode();
      update();
      if (mode === "branch") diagram.reveal(selectedId);
    });
  }

  function selectProject() {
    scoped = displayOrder.filter(task => projectId === "*" || task.projectId === projectId);
    const wanted = remembered.get(projectId) || selectedId;
    selectedId = scoped.find(task => task.id === wanted)?.id ?? scoped[0]?.id;
    setOptions(el("path-task"), scoped.map(task => [task.id, (repos.get(task.repositoryId)?.name || task.repositoryId) + " / " + task.code + " · " + task.title]));
    el("path-task").value = selectedId || "";
    buttons = scoped.map(task => {
      const button = doc.createElement("button");
      button.type = "button";
      button.className = "editorial-row";
      button.dataset.task = task.id;
      button.dataset.focusKey = "task-row:" + task.id;
      button.addEventListener("click", () => {
        selectTask(task.id);
        if (win.matchMedia("(max-width: 47.99rem)").matches) navigate("relations", true);
        else update();
      });
      return button;
    });
    el("task-list").replaceChildren(...buttons);
    el("task-count").textContent = scoped.length + " 件";
    const listRepositories = [...new Set(scoped.map(task => repos.get(task.repositoryId)?.name || task.repositoryId))];
    el('list-repo').textContent = listRepositories.join(' · ');
    el('list-repo').title = listRepositories.join(' · ');
    update();
    if (page === "progress" && mode === "branch") diagram.reveal(selectedId);
  }

  const navButtons = new Map();
  for (const [key, label] of Object.entries(pages)) {
    const tab = doc.createElement("button");
    tab.type = "button";
    tab.dataset.page = key;
    tab.innerHTML = icon(key) + label;
    tab.addEventListener("click", () => navigate(key));
    el("nav").append(tab);
    navButtons.set(key, tab);
  }
  setOptions(el("project"), [...projects.map(p => [p.id, p.name]), ["*", "すべてのプロジェクト"]]);
  el("project").value = projectId;
  el("project").addEventListener("change", () => {
    if (selectedId) remembered.set(projectId, selectedId);
    projectId = el("project").value;
    selectProject();
  });
  el("path-task").addEventListener("change", () => {
    selectTask(el("path-task").value);
    update();
  });
  el("path-open").addEventListener("click", () => navigate("relations", true));
  // Browser Back can reconstruct the selected map even after a full reload.
  for (const id of ["preview-review", "selected-review", "branch-review"]) {
    el(id).addEventListener("click", () => {
      win.history.replaceState(null, "", mapLocation(selectedId, projectId, page, mode));
    });
  }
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
  showMode();
  selectProject();
  navigate(page);
  if (restored) {
    const link = el(page === "relations" ? "selected-review" : mode === "branch" ? "branch-review" : "preview-review");
    if (page === "progress" && mode === "list" && win.matchMedia("(max-width: 47.99rem)").matches) {
      buttons.find(button => button.dataset.task === selectedId)?.focus();
    } else {
      (link.hidden ? el("page-name") : link).focus();
    }
  }
  schedule();
  return () => {
    diagram?.dispose();
    win.clearInterval(timer);
    doc.removeEventListener("visibilitychange", visibility);
  };
}

if (typeof document !== "undefined") mount(document, window);
