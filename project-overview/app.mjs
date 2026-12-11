import { isRegisteredResultKind } from "./domain/registered-result.mjs";
import {liveCIStates, liveProgressCIHTML} from "./ui/live-progress-ci.mjs";
import {htmlIfChanged, updatePanel} from "./ui/panel.mjs";
import {createBranchDiagram} from "./ui/branch-diagram.mjs";
import {historyPanel} from "./ui/history.mjs";
import {mountHubHeader} from "./ui/project-filter.mjs";
import {esc, projectNameText} from "./ui/project-label.mjs";
import {prepareFrame, readTask} from "./application/progress.mjs";
import {taskCatalog} from "./application/task-scope.mjs";
import {createUiSource, watchUiSource} from "./application/ui-source.mjs";
import {legacyProject, mapLink, readMapRoute, pageNames} from "./application/map-route.mjs";
import {commonFilters, filteredTasks, filterGroups, filterSummary, hasEmptySelection, legacyFilters, matchingCI, matchingRuns} from "./application/filters.mjs";
import {matchesScope, repositoryName, taskIdentity} from "./application/task-scope.mjs";
import {taskLabelHTML, taskTitleHTML} from "./ui/task-label.mjs";
import {taskProgressHTML} from "./ui/task-progress.mjs";
import {workLocation, workReturn} from "./application/work.mjs";
import {icon, taskDetailHTML, focusedTaskHTML, historyHTML} from "./views.mjs";

const rank = {active:0, approval:1, waiting:1, stale:2, unknown:3};
const ledgerStatuses = ["作業中", "本人待ち", "判断待ち", "準備済", "未確認", "保留", "稼働中"];
const ledgerRequest = {mode:"same-origin", redirect:"error", cache:"no-store"};

export function mount(doc, win, {uiSource, watch = watchUiSource,
  snapshot: initialSnapshot, readHistory: injectedHistory} = {}) {
  const el = id => doc.getElementById(id);
  const openTask = el("open-task");
  const ledgerEditor = el("task-ledger-editor");
  const ledgerRetry = el("task-ledger-retry");
  const recordedNext = el("task-recorded-next");
  const recordedNextValue = el("task-recorded-next-value");
  const latestRun = el("task-latest-run");
  const latestState = el("task-latest-run-state");
  const latestResult = el("task-latest-run-result");
  const runLabels = {ready:"実行待ち", claimed:"割り当て済み", running:"進捗報告あり", waiting:"待機中",
    verification:"確認待ち", failed:"実行失敗", accepted:"確認済み", recovery:"実行の確認が必要"};
  const resultLabels = {success:"Runnerの事前確認に成功", failed:"Runnerの事前確認に失敗"};
  const resultKindLabels = {matched:"対象の版と一致", mismatch:"対象の版と不一致",
    dirty:"未確定の変更あり", error:"事前確認を実行できず"};
  const canEditLedger = ledgerEditor && ledgerRetry && uiSource === undefined && !initialSnapshot &&
    /^https?:$/.test(win.location.protocol);
  uiSource ??= createUiSource(win);
  const ledgerForm = el("task-ledger-form");
  const ledgerFields = el("task-ledger-fields");
  const ledgerMessage = el("task-ledger-message");
  const ledgerStatus = el("task-ledger-status");
  const ledgerNext = el("task-ledger-next");
  const ledgerOwner = el("task-ledger-owner");
  const ledgerReason = el("task-ledger-reason");
  let ledgerEdit;
  let catalog = taskCatalog({});
  let reviewLink;
  let projects = [];
  let tasks = [];
  let displayOrder = [];
  let frame = {now:Date.now(), byTask:new Map(), agentCardEvidence:new Map()};
  let currentHistory = injectedHistory;
  let capabilities = {decisions:false, ci:false, history:false};
  let sourceStatus = "loading";
  let liveCI, liveCIExpiry;
  function clearLiveCI() {
    win.clearTimeout(liveCIExpiry);
    liveCI = undefined;
  }
  function liveCITarget(taskId, filters = filtersOf(route)) {
    const task = catalog.byId.get(taskId);
    const href = lastLocal?.reviewLink?.href;
    const pr = lastLocal?.progressCIPr;
    if (route.view !== "history" || capabilities.ci || sourceStatus !== "ready" ||
        lastLocal?.progressCITask !== taskId || lastLocal?.reviewLink?.taskId !== taskId ||
        !task || !matchesScope(task, catalog, filters) || !href || !Number.isSafeInteger(pr)) return null;
    return {taskId, pr, key:JSON.stringify([task.projectId, taskId, href])};
  }
  async function readProgressCI(taskId) {
    const target = liveCITarget(taskId);
    if (!target || (liveCI?.loading && liveCI.key === target.key)) return;
    clearLiveCI();
    const request = liveCI = {...target, loading:true};
    render(route, true);
    let value;
    try {
      const response = await win.fetch("/api/local/progress-ci?" + new URLSearchParams({id:taskId}),
        {...ledgerRequest, signal:AbortSignal.timeout(4000)});
      if (response.ok) value = await response.json();
    } catch { /* Cannot claim an observation if the read fails. */ }
    if (liveCI !== request || liveCITarget(taskId)?.key !== request.key) return;
    const now = win.Date.now();
    const valid = value?.pr === request.pr &&
      typeof value?.state === "string" && Object.hasOwn(liveCIStates, value.state) &&
      !["stale", "refreshing", "idle"].includes(value.state) &&
      typeof value.headSha === "string" && /^[a-f0-9]{40}$/u.test(value.headSha) &&
      Number.isSafeInteger(value.observedAt) && Number.isSafeInteger(value.expiresAt) &&
      value.observedAt >= 0 && value.observedAt <= now && value.expiresAt > now;
    const result = liveCI = {...target, value:valid ? value : {state:"unavailable"}};
    if (valid) liveCIExpiry = win.setTimeout(() => {
      if (liveCI !== result || liveCITarget(taskId)?.key !== result.key) return;
      liveCI = {...target, value:{pr:value.pr, state:"stale", observedAt:value.observedAt}};
      render(route, true);
    }, Math.min(value.expiresAt - win.Date.now(), 60_000));
    render(route, true);
  }
  const reviewList = el("review-list");
  const refreshProgressCI = event => {
    const action = event.target?.closest?.("button[data-progress-ci]");
    if (action && reviewList.contains(action)) void readProgressCI(action.dataset.progressCi);
  };
  reviewList.addEventListener("click", refreshProgressCI);

  let lastLocal;
  const repos = () => catalog.repos;
  const projectsById = () => catalog.projectsById;
  const readLocation = () => {
    const query = new URLSearchParams(win.location.search);
    if (!query.has("project") && !query.has("task") && !query.has("f") &&
        !projects.some(project => project.id === "hub")) query.set("project", "*");
    const incoming = readMapRoute(query, displayOrder, projects, catalog);
    if (query.get("mode") === "task" && query.has("task") && incoming.mode !== "task") {
      incoming.unavailableTask = query.get("task");
    }
    if (incoming.filters && incoming.mode === "branch" && !query.has("task")) {
      incoming.task = filteredTasks(displayOrder, catalog, frame, "overview", incoming.filters)[0]?.id;
    }
    return incoming;
  };
  let route = readLocation();
  const href = (destination = route) => mapLink(destination);
  const filtersOf = item => item.filters ?? legacyFilters(item.project, projects);
  const isGraph = () => sourceStatus === "ready" && route.mode === "branch" &&
    !hasEmptySelection(filterGroups(catalog, frame, route.view), filtersOf(route));
  const isDetail = () => route.mode === "task";
  const navLinks = new Map();
  let scoped = [];
  let diagram;
  let diagramScope;
  const remembered = new Map();
  const overviewPositions = new Map();
  const entryPositions = new Map();
  let entryId = win.history.state?.hubEntry ?? 0;
  let lastEntryId = entryId;
  let source = win.history.state?.source;
  let workBack = win.history.state?.workBack ?? 0;
  const historyOptions = {
    read:request => currentHistory(request), now:() => frame.now, storage:() => win.localStorage,
    repoLabel:id => repositoryName(repos().get(id), catalog),
    taskLabel:id => {
      const task = catalog.byId.get(id);
      return task ? taskIdentity(task, catalog).title : id;
    },
  };
  const changes = historyPanel(doc, "project-changes", historyOptions);
  const taskEvents = historyPanel(doc, "task-events", historyOptions);

  function setOptions(select, pairs) {
    select.replaceChildren(...pairs.map(([value, label]) => {
      const option = doc.createElement("option");
      option.value = value;
      option.textContent = label;
      return option;
    }));
  }

  function showRecordedNext(value) {
    if (!recordedNext || !recordedNextValue) return;
    const text = typeof value === "string" ? value.trim() : "";
    recordedNextValue.textContent = text;
    recordedNext.hidden = !text;
  }

  function showLatestRun(value, planning) {
    if (!latestRun || !latestState || !latestResult) return;
    const state = value && Object.hasOwn(runLabels, value.state) ? runLabels[value.state] :
      planning === "planned" ? "実行計画あり" : "";
    const generic = state && value && Object.hasOwn(resultLabels, value.registeredResult) ? resultLabels[value.registeredResult] : "";
    const result = generic && isRegisteredResultKind(value.registeredResultKind,value.registeredResult)
      ? resultKindLabels[value.registeredResultKind] : generic;
    if (latestState.textContent !== state) latestState.textContent = state;
    if (latestResult.textContent !== result) latestResult.textContent = result;
    latestRun.hidden = !state;
  }

  const fixedGitDate = new Intl.DateTimeFormat("ja-JP", {month:"numeric", day:"numeric", hour:"2-digit",
    minute:"2-digit", timeZone:"Asia/Tokyo"});
  function showFixedGitReceipt(value) {
    const row = el("task-fixed-git-receipt");
    const machine = el("task-fixed-git-machine");
    const received = el("task-fixed-git-received");
    if (!row || !machine || !received) return;
    const time = value?.serverObservedAtMs;
    const status = value?.status;
    const valid = ["fresh", "stale"].includes(status) && typeof value?.registeredMachine === "string" && /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(value.registeredMachine) &&
      Number.isSafeInteger(time) && time >= Date.UTC(2000, 0, 1) && time <= Date.now();
    row.hidden = !valid;
    const label = valid ? value.registeredMachine + " · AIワーカー未観測" : "";
    const stamp = valid ? (status === "stale" ? "最終受信 " : "Hub 受信 ") + fixedGitDate.format(time)
      + " JST" + (status === "stale" ? "（更新なし）" : "") : "";
    if (valid) row.dataset.observationStatus = status;
    else delete row.dataset.observationStatus;
    if (machine.textContent !== label) machine.textContent = label;
    if (received.textContent !== stamp) received.textContent = stamp;
    if (valid) received.dateTime = new Date(time).toISOString();
    else received.removeAttribute("datetime");
  }

  function clearLiveLedger() {
    showLatestRun();
    showFixedGitReceipt();
  }

  function cancelLedgerRead(edit) {
    const controller = edit?.readController;
    if (!controller) return;
    edit.readController = undefined;
    edit.loading = false;
    controller.abort();
  }

  function showLedgerReadError(edit) {
    if (!edit.maintenance) return;
    ledgerFields.disabled = true;
    ledgerEditor.hidden = false;
    ledgerRetry.hidden = false;
    ledgerMessage.textContent = "原本を読み込めませんでした。";
  }

  async function loadLedgerTask(edit) {
    if (edit.loading) return;
    edit.loading = true;
    const controller = new AbortController();
    edit.readController = controller;
    const active = () => edit === ledgerEdit && edit.readController === controller;
    const timeout = win.setTimeout(() => controller.abort(), 4000);
    ledgerFields.disabled = true;
    ledgerRetry.setAttribute("aria-disabled", "true");
    try {
      const response = await win.fetch(`/api/tasks?id=${encodeURIComponent(edit.id)}`, {...ledgerRequest, signal:controller.signal});
      const available = response.ok && response.headers.get("X-Hub-Local-Management") === "available";
      const data = available ? await response.json() : null;
      if (!active()) return;
      if (controller.signal.aborted || response.status >= 500 || response.status === 408 || response.status === 429) {
        clearLiveLedger();
        showLedgerReadError(edit);
        return;
      }
      const task = data?.task;
      if (task?.id !== edit.id || !Number.isSafeInteger(data.revision) || data.revision < 1 ||
          typeof task.nextAction !== "string" || typeof task.owner !== "string" ||
          !(ledgerStatuses.includes(task.status) || task.status === "完了")) {
        clearLiveLedger();
        showRecordedNext();
        ledgerRetry.hidden = true;
        ledgerEditor.hidden = true;
        ledgerEditor.open = false;
        return;
      }
      showRecordedNext(task.nextAction);
      const run = data.latestRun;
      const validRun = run && typeof run === "object" && !Array.isArray(run) &&
        typeof run.state === "string" && Object.hasOwn(runLabels, run.state) &&
        Object.keys(run).every(key => ["state", "registeredResult", "registeredResultKind"].includes(key)) &&
        (!Object.hasOwn(run, "registeredResultKind") || isRegisteredResultKind(run.registeredResultKind,run.registeredResult)) &&
        (!Object.hasOwn(run, "registeredResult") ||
          (typeof run.registeredResult === "string" && Object.hasOwn(resultLabels, run.registeredResult)));
      const planning = !Object.hasOwn(data, "latestRun") && response.headers.get("X-Hub-Task-Planning");
      showLatestRun(validRun ? run : undefined, planning);
      showFixedGitReceipt(validRun && ["claimed", "running"].includes(run.state) ? data.fixedGitObservation : undefined);
      if (!edit.maintenance) return;
      edit.task = task;
      edit.revision = data.revision;
      const choices = task.status === "完了" ? [...ledgerStatuses, task.status] : ledgerStatuses;
      setOptions(ledgerStatus, choices.map(status => [status, status]));
      ledgerStatus.value = task.status;
      ledgerNext.value = task.nextAction;
      ledgerOwner.value = task.owner;
      edit.nextValue = ledgerNext.value;
      edit.ownerValue = ledgerOwner.value;
      ledgerReason.value = "";
      ledgerMessage.textContent = "";
      ledgerFields.disabled = false;
      ledgerEditor.hidden = false;
      if (doc.activeElement === ledgerRetry) ledgerStatus.focus();
      ledgerRetry.hidden = true;
    } catch {
      if (active()) {
        clearLiveLedger();
        showLedgerReadError(edit);
      }
    } finally {
      win.clearTimeout(timeout);
      if (active()) {
        edit.loading = false;
        edit.readController = undefined;
        ledgerRetry.removeAttribute("aria-disabled");
      }
    }
  }

  function selectLedgerTask(selected) {
    const id = canEditLedger && lastLocal?.capabilities?.taskDetail ? selected?.id : undefined;
    const query = new URLSearchParams(win.location.search);
    const localMaintenance = win.location.protocol === "http:" && ["localhost", "127.0.0.1"].includes(win.location.hostname);
    const maintenance = localMaintenance && !!id && lastLocal?.capabilities?.taskEdit === true &&
      query.getAll("maintenance").length === 1 && query.get("maintenance") === "1" &&
      query.getAll("task").length === 1 && query.get("task") === id && query.get("mode") === "task";
    if (id === ledgerEdit?.id && maintenance === (ledgerEdit?.maintenance ?? false)) return;
    cancelLedgerRead(ledgerEdit);
    showRecordedNext();
    clearLiveLedger();
    ledgerRetry.removeAttribute("aria-disabled");
    ledgerEditor.hidden = true;
    ledgerEditor.open = false;
    ledgerForm.reset();
    ledgerRetry.hidden = true;
    ledgerMessage.textContent = "";
    ledgerEdit = id ? {id, maintenance} : undefined;
    if (ledgerEdit) void loadLedgerTask(ledgerEdit);
  }

  function retryLedgerTask() {
    const edit = ledgerEdit;
    if (ledgerEditor.open && edit?.maintenance && !edit.task && !edit.loading && !edit.saving) {
      void loadLedgerTask(edit);
    }
  }

  function reopenLedgerEditor() {
    if (ledgerRetry.hidden) retryLedgerTask();
  }

  async function saveLedgerTask(event) {
    event.preventDefault();
    const edit = ledgerEdit;
    if (!edit?.maintenance || !edit.task || edit.saving || ledgerEditor.hidden || !ledgerEditor.open ||
        !isDetail() || route.task !== edit.id || !lastLocal?.capabilities?.taskEdit) return;
    const status = ledgerStatus.value;
    const nextAction = ledgerNext.value === edit.nextValue ? edit.task.nextAction : ledgerNext.value;
    const owner = ledgerOwner.value === edit.ownerValue ? edit.task.owner : ledgerOwner.value;
    const reason = ledgerReason.value.trim();
    if (!(ledgerStatuses.includes(status) || status === "完了" && edit.task.status === status) ||
        !nextAction.trim() || !owner.trim() || !reason) {
      ledgerMessage.textContent = "状態、次のアクション、担当者、変更理由を確認してください。";
      return;
    }
    edit.saving = true;
    ledgerFields.disabled = true;
    ledgerMessage.textContent = "保存しています…";
    const {revision} = edit;
    let response;
    try {
      response = await win.fetch(`/api/tasks?id=${encodeURIComponent(edit.id)}`, {
        ...ledgerRequest, method:"PATCH", headers:{"Content-Type":"application/json"},
        body:JSON.stringify({revision, changes:{status, owner, nextAction}, reason}),
      });
    } catch { /* A connection failure uses the same feedback as a failed save. */ }
    edit.saving = false;
    if (edit === ledgerEdit) {
      if (response?.ok || response?.status === 409) edit.task = undefined;
      else ledgerFields.disabled = false;
      if (response?.ok) showRecordedNext(nextAction);
      else if (response?.status === 409) showRecordedNext();
      ledgerMessage.textContent = response?.ok ? "保存しました。続けて編集するには編集欄を開き直してください。"
        : response?.status === 409 ? "原本が更新されました。入力内容を確認し、編集欄を開き直してから保存してください。"
        : response?.status === 400 ? "選択した状態を確認し、担当者、次のアクション、変更理由を各1〜2000文字で入力してください。"
        : "保存を確認できませんでした。";
    }
    if (response?.ok) {
      stopWatch.refresh();
    }
  }
  if (canEditLedger) {
    ledgerEditor.addEventListener("toggle", reopenLedgerEditor);
    ledgerRetry.addEventListener("click", retryLedgerTask);
    ledgerForm.addEventListener("submit", saveLedgerTask);
  }

  function refreshScope() {
    const candidates = filteredTasks(displayOrder, catalog, frame, isDetail() ? "projects" : route.view, filtersOf(route));
    if (candidates.length !== scoped.length || candidates.some((task, index) => scoped[index] !== task)) scoped = candidates;
  }

  function replacePanel(element, markup) {
    element.lastMarkup = undefined;
    htmlIfChanged(element, markup);
  }

  function update(panel = updatePanel) {
    const filters = filtersOf(route);
    const groups = filterGroups(catalog, frame, route.view);
    header.setFilters(groups, filters);
    if (el("filter-summary")) el("filter-summary").textContent = filterSummary(groups, filters);
    refreshScope();
    const selected = scoped.find(task => task.id === route.task);
    selectLedgerTask(isDetail() ? selected : undefined);
    const count = el("result-count");
    if (count && !isDetail() && route.view !== "history") count.textContent = "タスク " + scoped.length + " 件";
    const empty = el("no-filter-results");
    if (empty) empty.hidden = isDetail() || !!scoped.length || hasEmptySelection(groups, filters);
    openTask.hidden = !selected;
    if (isGraph()) {
      diagram ??= createBranchDiagram(el("branch-plot"), id => go({...route, task:id}, "node"));
      if (diagramScope !== scoped) {
        diagram.setGraph(catalog, scoped);
        diagramScope = scoped;
      }
      diagram.update(frame, route.task);
      htmlIfChanged(el("branch-selection"), selected ? taskLabelHTML(selected, catalog) : "選択中のタスク");
      panel(el("branch-detail"), focusedTaskHTML(selected, frame,
        {...catalog, capabilities, visibleIds:new Set(scoped.map(task => task.id))}));
    } else if (isDetail()) {
      if (!selected) return;
      const identity = taskIdentity(selected, catalog);
      const knownRepo = identity.repository && catalog.owners?.has(identity.repository.ownerId)
        ? identity.repoName : identity.repository?.name;
      htmlIfChanged(el("task-context"), (knownRepo
        ? [knownRepo, identity.project?.name] : [identity.project && identity.scope]).filter(Boolean).map(esc).join(" · "));
      panel(el("full-path"), taskDetailHTML(selected, frame,
        {...catalog, capabilities, visibleIds:new Set(scoped.map(task => task.id))}));
    } else if (route.view === "progress") {
      panel(el("agent-map"), scoped.length ? taskProgressHTML(scoped, {
        now:frame.now,
        capabilities,
        taskIdentity:task => taskIdentity(task, catalog).id,
        renderTaskLabel:task => taskLabelHTML(task, catalog),
        runsForTask:task => matchingRuns(task, frame, filters)
          .map(run => ({run, evidence:frame.agentCardEvidence?.get(run.runKey)})),
        ciForTask:task => matchingCI(task, frame, {ci:filters.ci}),
        taskDetailHref:task => href(taskDestination(task.id)),
      }) : "");
    } else if (route.view === "history") {
      if (!capabilities.ci) {
        const configured = scoped.find(task => task.id === lastLocal?.progressCITask);
        if (configured) {
          const item = liveCI?.key === liveCITarget(configured.id, filters)?.key ? liveCI : null;
          el("history-count").textContent = "";
          if (count) count.textContent = "";
          panel(reviewList, liveProgressCIHTML(configured, item));
          return;
        }
        el("history-count").textContent = "";
        if (count) count.textContent = "PR・CI の評価記録を確認できません";
        panel(el("review-list"), '<p class="empty">PR・CI の評価記録はこの接続では利用できません。</p>');
        return;
      }
      const history = historyHTML(scoped, frame, catalog, filters, task => href(taskDestination(task.id)));
      el("history-count").textContent = "PR・評価対象版 " + history.count + " 件";
      if (count) count.textContent = el("history-count").textContent + (history.unbound ? " · 評価対象 PR 未確認 " + history.unbound + " 件" : "");
      panel(el("review-list"), history.html);
    }
  }

  function destination(view) {
    return {...route, view, mode:view === "overview" ? "branch" : "list", fromWork:undefined, unavailableTask:undefined,
      ...(route.filters && {filters:view === route.view && !isDetail() ? route.filters : commonFilters(route.filters)})};
  }

  function taskDestination(task = route.task) {
    return {...destination("overview"), mode:"task", task, fromWork:route.fromWork,
      ...(route.filters && {filters:commonFilters(route.filters)})};
  }

  function connect(link, activate) {
    link.addEventListener("click", event => {
      if (sourceStatus !== "ready") return;
      if (event.defaultPrevented || (event.button != null && event.button !== 0) ||
          event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
      event.preventDefault();
      activate();
    });
  }

  function render(previous, preservePanels = false) {
    const {project, task, view} = route;
    const selected = catalog.byId.get(task);
    const filters = filtersOf(route);
    if (liveCI && liveCITarget(liveCI.taskId, filters)?.key !== liveCI.key) clearLiveCI();
    const groups = filterGroups(catalog, frame, isDetail() ? "projects" : view);
    const empty = hasEmptySelection(groups, filters);
    if (project !== previous?.project) {
      const extra = project === "" ? [[project, "選択なし"]] : project.includes(",") ? [[project, "選択したプロジェクト"]] : [];
      setOptions(el("project"), [...projectOptions, ...extra]);
    }
    remembered.set(project, task);
    el("project").value = project;
    header.setFilters(groups, filters);
    const scope = el("filter-summary");
    if (scope) {
      scope.textContent = filterSummary(groups, filters);
      scope.hidden = isDetail();
      el("result-count").hidden = isDetail();
      el("task-route-notice").hidden = !route.unavailableTask;
    }
    const common = commonFilters(filters);
    const overviewCurrent = view === "overview" && !isDetail() ? "page" : "location";
    header.setDestinations("overview", key => key === "overview"
      ? mapLink({view:"overview", mode:"branch", filters:common})
      : workLocation({view:key, filters:common}), overviewCurrent);

    const graph = isGraph();
    const detail = isDetail();
    changes.select(capabilities.history && currentHistory && graph && projectsById().has(project) ? project : null);
    const canReadTaskHistory = detail && selected && !empty && currentHistory &&
      (capabilities.history || capabilities.taskHistory) && matchesScope(selected, catalog, filters);
    taskEvents.select(canReadTaskHistory ? selected.projectId : null, canReadTaskHistory ? selected.id : null);
    el("project-changes-hint").textContent = capabilities.history ?
      "変更履歴はプロジェクトを選ぶと表示できます。" : "変更履歴はこの接続では利用できません。";
    el("task-events").hidden = !canReadTaskHistory;
    el("no-project-selection").hidden = !empty;
    el("progress").hidden = empty || view !== "progress";
    el("branch-view").hidden = !graph;
    el("task-breadcrumb").hidden = !detail;
    el("task-detail").hidden = !detail;
    const taskReview = el("task-local-review");
    if (taskReview) {
      taskReview.hidden = !detail || !reviewLink || selected?.id !== reviewLink.taskId;
      if (taskReview.hidden) taskReview.removeAttribute("href");
      else taskReview.href = reviewLink.href;
    }
    el("history").hidden = empty || view !== "history";
    for (const [page, link] of navLinks) {
      link.href = href(destination(page));
      if (page === view) link.setAttribute("aria-current", "page");
      else link.removeAttribute("aria-current");
    }

    openTask.hidden = !selected;
    if (selected) openTask.href = href(taskDestination());
    else openTask.removeAttribute("href");
    el("overview-context").textContent = "";
    const heading = detail && selected ? selected.title : pageNames[view];
    if (detail) htmlIfChanged(el("page-name"), taskTitleHTML(selected, catalog, "task-code"));
    else el("page-name").textContent = heading;
    doc.title = heading + (detail ? " · 概要" : "") + " · Xpotato Hub";
    if (detail) {
      el("task-overview").href = href(destination("overview"));
      const returnHref = workReturn(route.fromWork, projects);
      el("task-back").hidden = !source && !returnHref;
      if (source) {
        el("task-back").textContent = (source.route.view === "overview" ? "分岐図" : pageNames[source.route.view]) + "へ戻る";
        el("task-back").href = href(source.route);
      } else if (returnHref) {
        el("task-back").textContent = "元の一覧へ戻る";
        el("task-back").href = returnHref;
      }
      if (task !== previous?.task) el("full-path").scrollTop = 0;
    }
    update(preservePanels ? updatePanel : replacePanel);
  }

  const disclosurePanel = () => isDetail() ? el("full-path")
    : route.view === "progress" ? el("agent-map") : route.view === "history" ? el("review-list") : null;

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
    win.history.replaceState({hubEntry:entryId, position:snapshot, source, workBack}, "");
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
    if (intent === "project") target = el("project");
    if (intent === "filter") target = el("filter-toggle");
    if (isGraph()) {
      if (snapshot) {
        diagram.restorePosition(route.task, snapshot.left, snapshot.top, !target, snapshot.zoom);
      } else if (intent !== "initial") {
        diagram.reveal(route.task, !target);
      }
    } else if (!target && intent !== "initial") {
      const summary = route.view === "progress" && intent === "deep" &&
        Array.from(el("agent-map").querySelectorAll(".task-progress-summary"))
          .find(item => item.dataset.focusKey === "task-progress:" + route.task + ":summary");
      target = summary || el("page-name");
    }
    if (target) {
      target.focus({preventScroll:true});
      if (doc.activeElement !== target) el("page-name").focus({preventScroll:true});
    }
    if (snapshot) {
      if (isDetail()) el("full-path").scrollTop = snapshot.path || 0;
      win.scrollTo(0, snapshot.y);
    } else if (intent === "deep" && route.view === "progress") {
      target?.scrollIntoView?.({block:"nearest"});
    } else if (["heading", "overview", "project", "filter"].includes(intent)) {
      win.scrollTo(0, 0);
    }
  }

  function go(next, intent, origin, restore) {
    if (sourceStatus !== "ready") return;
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
    workBack = next.fromWork && next.fromWork === previous.fromWork && workBack ? workBack + 1 : 0;
    entryId = ++lastEntryId;
    win.history.pushState({hubEntry:entryId, source, workBack}, "", address);
    route = next;
    render(previous);
    place(intent, restore ?? (intent === "overview" ? overviewPositions.get(address) : null));
  }

  function followTask(event) {
    const button = event.target.closest?.("[data-focus-task]");
    const selected = catalog.byId.get(button?.dataset.focusTask);
    if (!selected || !matchesScope(selected, catalog, filtersOf(route))) return;
    if (event.currentTarget === el("branch-detail")) {
      if (scoped.includes(selected)) go({...route, task:selected.id}, "node", button);
      return;
    }
    go(taskDestination(selected.id), "heading", button);
  }
  for (const id of ["branch-detail", "full-path"]) el(id).addEventListener("click", followTask);
  for (const id of ["agent-map", "review-list"]) {
    el(id).addEventListener("click", event => {
      const link = event.target.closest?.("a[data-focus-task]");
      if (!link || event.defaultPrevented || (event.button != null && event.button !== 0) ||
          event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
      event.preventDefault();
      go(taskDestination(link.dataset.focusTask), "heading", link);
    });
  }

  const pages = Object.entries(pageNames);
  for (const [page, label] of pages) {
    const link = doc.createElement("a");
    link.dataset.page = page;
    link.dataset.focusKey = "nav:" + page;
    const navLabel = page === "overview" ? '<span class="nav-label-full">概要（分岐図）</span><span class="nav-label-compact" aria-hidden="true">概要</span>' : "<span>" + label + "</span>";
    if (page === "overview") link.setAttribute("aria-label", label);
    link.innerHTML = icon(page === "overview" ? "relations" : page) + navLabel;
    link.href = page === "overview" ? "./index.html" : "./index.html?view=" + page;
    connect(link, () => go(destination(page), page === "overview" ? "overview" : "heading", link));
    el("nav").append(link);
    navLinks.set(page, link);
  }
  const projectOptions = [...projects.map(p => [p.id, projectNameText(p)]), ["*", "すべてのプロジェクト"]];
  const header = mountHubHeader(doc, {win, apply(selection) {
    const project = legacyProject(selection, projects);
    const next = {...route, filters:selection, project, unavailableTask:undefined};
    const candidates = filteredTasks(displayOrder, catalog, frame, isDetail() ? "projects" : route.view, selection);
    const selected = candidates.find(task => task.id === route.task);
    if (!selected && isDetail()) { next.mode = "branch"; next.fromWork = undefined; }
    next.task = selected?.id ?? candidates[0]?.id;
    go(next, "filter", el("filter-toggle"));
  }});
  const hasProjectDialog = typeof el("project-filter").showModal === "function";
  el("project-label").hidden = hasProjectDialog;
  el("project").hidden = hasProjectDialog;
  const projectDisplay = el("project").parentElement;
  if (projectDisplay?.classList.contains("project-display")) projectDisplay.hidden = hasProjectDialog;
  connect(openTask, () => {
    if (!openTask.hidden) go(taskDestination(), "heading", openTask);
  });
  connect(el("task-overview"), () => go(destination("overview"), "overview", el("task-overview")));
  connect(el("task-back"), () => {
    if (!source) {
      const back = workReturn(route.fromWork, projects);
      if (!back) return;
      if (workBack) win.history.go(-workBack);
      else win.location.assign(new URL(back, win.location.href).href);
      return;
    }
    if (source.steps) win.history.go(-source.steps);
    else go(source.route, "history", el("task-back"), source.position);
  });
  function changeProject(project, intent, origin) {
    const filters = {...filtersOf(route)};
    if (project === "*") delete filters.project;
    else filters.project = legacyFilters(project, projects).project;
    const candidates = filteredTasks(displayOrder, catalog, frame, isDetail() ? "projects" : route.view, filters);
    const wanted = remembered.get(project) ?? route.task;
    const task = candidates.find(item => item.id === wanted) ?? candidates[0];
    const page = destination(route.view);
    go({...page, project, task:task?.id, ...(route.filters && {filters})}, intent, origin);
  }
  el("project").addEventListener("change", () => changeProject(el("project").value, "project", el("project")));

  function focusFragment() {
    const id = win.location.hash.slice(1);
    if (id !== "main" && !(id === "branch-selection" && isGraph())) return false;
    el(id).focus();
    return true;
  }
  function restoreHistory() {
    header.dismiss();
    if (sourceStatus === "ready") rememberPosition(position());
    const previous = route;
    route = readLocation();
    const state = win.history.state;
    workBack = state?.workBack ?? 0;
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
    if (sourceStatus !== "ready") {
      setSourceStatus(sourceStatus);
      return;
    }
    render(previous);
    const snapshot = entryPositions.get(entryId) ?? state?.position;
    if (snapshot || !focusFragment()) place("history", snapshot);
  }
  const pageHide = () => {
    if (sourceStatus === "ready") saveEntry();
    header.dismiss();
  };
  win.addEventListener("pagehide", pageHide);
  win.addEventListener("popstate", restoreHistory);

  win.history.scrollRestoration = "manual";
  let initialRender = true;
  function setSourceStatus(status) {
    sourceStatus = status;
    const message = {loading:"Hub データを確認しています…",
      unavailable:"この端末の Hub データに接続できません。",
      unauthorized:"Hub データの閲覧が許可されていません。",
      error:"Hub データを読み込めませんでした。"}[status] ?? "";
    el("source-status").textContent = message;
    el("source-status").hidden = status === "ready";
    if (status === "ready") return;
    clearLiveCI();
    selectLedgerTask();
    const title = el("page-name");
    title.textContent = pageNames[route.view];
    title.lastMarkup = undefined;
    doc.title = title.textContent + " · Xpotato Hub";
    el("task-breadcrumb").hidden = true;
    el("result-count").textContent = "";
    el("filter-summary").textContent = "";
    el("branch-view").hidden = true;
    el("task-detail").hidden = true;
    el("progress").hidden = true;
    el("history").hidden = true;
    el("open-task").hidden = true;
    el("no-filter-results").hidden = true;
    el("no-project-selection").hidden = true;
    el("task-route-notice").hidden = true;
    header.setFilters({scope:[], local:[]}, {});
    header.dismiss();
  }
  function restoreInitialPosition() {
    const query = new URLSearchParams(win.location.search);
    const returning = isDetail() && ["#page-name", "#task-review", "#selected-review", "#preview-review"].includes(win.location.hash);
    const snapshot = win.history.state?.position;
    if (isDetail() && route.fromWork && !returning) {
      try {
        const pending = win.sessionStorage.getItem("xpotato.work-detail");
        win.sessionStorage.removeItem("xpotato.work-detail");
        if (pending === win.location.pathname + win.location.search) workBack = 1;
      } catch { /* The validated return link is still available. */ }
    }
    const legacy = query.has("scope") || query.get("view") === "relations" ||
      (query.get("view") === "progress" && query.get("mode") === "branch") ||
      (query.get("mode") === "task" && !isDetail());
    const address = returning ? href() : legacy ? href() + win.location.hash : undefined;
    win.history.replaceState({hubEntry:entryId, position:snapshot, source, workBack}, "", address);
    const initialIntent = isDetail() || query.has("task") ? "deep" : "initial";
    if (focusFragment()) return;
    // 読み込み中に利用者が移したフォーカスを初回の見出しで奪わない。
    const active = doc.activeElement;
    const hasFocus = active && active !== doc.body && active !== doc.documentElement;
    if (isDetail() && !snapshot && !returning && hasFocus) return;
    place(snapshot ? "history" : initialIntent, snapshot);
  }
  function acceptSnapshot(next) {
    const stale = next?.status === "transient" && lastLocal;
    const notice = el("source-stale");
    const message = stale ? "更新できません。前回のデータを表示中。" : "";
    if (notice.textContent !== message) notice.textContent = message;
    if (stale) {
      cancelLedgerRead(ledgerEdit);
      clearLiveLedger();
      if (liveCI) {
        clearLiveCI();
        render(route, true);
      }
      return;
    }
    if (lastLocal && next === lastLocal) {
      if (ledgerEdit && !ledgerEdit.maintenance) void loadLedgerTask(ledgerEdit);
      return;
    }
    const status = ["ready", "unavailable", "unauthorized"].includes(next?.status) ? next.status : "error";
    lastLocal = status === "ready" && next.source === "local" ? next : undefined;
    setSourceStatus(status);
    if (status !== "ready") {
      selectLedgerTask();
      catalog = taskCatalog({});
      projects = [];
      tasks = [];
      displayOrder = [];
      frame = next?.frame ?? {now:Date.now(), byTask:new Map()};
      capabilities = {decisions:false, ci:false, history:false};
      currentHistory = undefined;
      changes.select(null);
      taskEvents.select(null);
      diagram?.dispose();
      diagram = undefined;
      diagramScope = undefined;
      setOptions(el("project"), [["*", "すべてのプロジェクト"]]);
      for (const id of ["branch-detail", "full-path", "agent-map", "review-list"]) {
        el(id).replaceChildren();
        el(id).lastMarkup = undefined;
      }
      el("branch-plot").replaceChildren();
      return;
    }
    const previousCatalog = catalog;
    catalog = next.catalog;
    reviewLink = next.reviewLink;
    projects = next.projects;
    tasks = next.tasks;
    frame = next.frame?.byTask ? next.frame : prepareFrame(next.frame, tasks);
    capabilities = next.capabilities ?? capabilities;
    currentHistory = injectedHistory ?? next.readHistory;
    const catalogChanged = catalog !== previousCatalog;
    if (catalogChanged) {
      displayOrder = [...tasks].sort((a,b) => (rank[readTask(frame, a).activity.kind] ?? 3) -
        (rank[readTask(frame, b).activity.kind] ?? 3));
      diagramScope = undefined;
    }
    const previous = route;
    route = readLocation();
    if (route.mode === "task" && !catalog.byId.has(route.task)) {
      route = {...route, mode:"branch", unavailableTask:route.task || "未指定", fromWork:undefined};
    }
    const options = [...projects.map(p => [p.id, projectNameText(p)]), ["*", "すべてのプロジェクト"]];
    projectOptions.splice(0, projectOptions.length, ...options);
    if (catalogChanged || initialRender) setOptions(el("project"), projectOptions);
    render(initialRender ? undefined : previous, !initialRender);
    if (!initialRender && previous.mode === "task" && route.mode !== "task") {
      el("page-name").focus({preventScroll:true});
    }
    if (initialRender) restoreInitialPosition();
    initialRender = false;
  }
  setSourceStatus("loading");
  header.setDestinations("overview", key => key === "overview" ? "./index.html" : workLocation({view:key, project:"*"}));
  let stopWatch;
  if (initialSnapshot) acceptSnapshot(initialSnapshot);
  else stopWatch = watch(doc, win, uiSource, acceptSnapshot);
  return () => {
    clearLiveCI();
    reviewList.removeEventListener("click", refreshProgressCI);
    stopWatch?.();
    selectLedgerTask();
    if (canEditLedger) {
      ledgerEditor.removeEventListener("toggle", reopenLedgerEditor);
      ledgerRetry.removeEventListener("click", retryLedgerTask);
      ledgerForm.removeEventListener("submit", saveLedgerTask);
    }
    header.dispose();
    win.removeEventListener("pagehide", pageHide);
    win.removeEventListener("popstate", restoreHistory);
    diagram?.dispose();
    changes.dispose();
    taskEvents.dispose();
  };
}

if (typeof document !== "undefined") mount(document, window);
