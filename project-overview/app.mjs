import {projects, repositories, tasks, edges, demoFrame} from "./demo.mjs";
import {activity} from "./model.mjs";
import {icon, time, rowHTML, rowLabel, summaryHTML, pathHTML, historyHTML} from "./views.mjs";

const pages = {progress:"進捗", relations:"依存関係", history:"レビュー履歴"};
const rank = {active:0, waiting:1, stale:2, unknown:3};
const initial = demoFrame(0);
const initialRank = task => rank[activity(initial.state, task, initial.now).kind];
const displayOrder = [...tasks].sort((a,b) => initialRank(a) - initialRank(b));
const repos = new Map(repositories.map(repo => [repo.id, repo]));
const projectNames = new Map(projects.map(project => [project.id, project.name]));
const catalog = {edges, byId:new Map(tasks.map(task => [task.id, task])), repos};

function htmlIfChanged(el, html) {
  if (el.lastMarkup === html) return;
  el.innerHTML = html;
  el.lastMarkup = html;
}

export function mount(doc, win) {
  const el = id => doc.getElementById(id);
  let page = "progress";
  let projectId = "hub";
  let selectedId;
  let scoped = [];
  let buttons = [];
  const remembered = new Map();
  let elapsed = 0;
  let playingFrom = win.performance.now();
  let timer;
  let frame = initial;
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

  function update() {
    frame = demoFrame(seconds());
    const selected = catalog.byId.get(selectedId);
    el("clock-time").textContent = time(frame.now);
    el("clock-time").dateTime = new Date(frame.now).toISOString();
    if (page === "progress") {
      htmlIfChanged(el("summary"), summaryHTML(scoped, frame));
      for (const [index, task] of scoped.entries()) {
        const button = buttons[index];
        button.setAttribute("aria-pressed", String(task.id === selectedId));
        button.setAttribute("aria-label", rowLabel(task, frame, catalog));
        htmlIfChanged(button, rowHTML(task, frame, repos.get(task.repositoryId)?.name, projectId === "*" ? projectNames.get(task.projectId) : ""));
      }
      htmlIfChanged(el("preview"), pathHTML(selected, frame, catalog, true));
    } else if (page === "relations") {
      htmlIfChanged(el("full-path"), pathHTML(selected, frame, catalog));
    } else {
      const history = historyHTML(scoped, frame, repos);
      el("history-count").textContent = history.count + " 件";
      htmlIfChanged(el("review-list"), history.html);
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
    if (moveFocus) el("page-name").focus();
  }

  function selectTask(id) {
    selectedId = id;
    remembered.set(projectId, id);
    el("path-task").value = id;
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
  }

  const navButtons = new Map();
  for (const [key, label] of Object.entries(pages)) {
    const tab = doc.createElement("button");
    tab.type = "button";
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
  function schedule() {
    win.clearInterval(timer);
    if (!doc.hidden && playingFrom !== null) timer = win.setInterval(update, 1000);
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
    update();
    schedule();
  });
  clockButton.title = "デモ時計を一時停止";
  doc.addEventListener("visibilitychange", visibility);
  selectProject();
  navigate(page);
  schedule();
  return () => {
    win.clearInterval(timer);
    doc.removeEventListener("visibilitychange", visibility);
  };
}

if (typeof document !== "undefined") mount(document, window);
