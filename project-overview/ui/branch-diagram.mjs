import {taskLabelText, taskScopeHTML, taskTitleHTML} from "./task-label.mjs";
import {readTask} from "../application/progress.mjs";
import {branchLayout, routeBranchEdges} from "./branch-layout.mjs";
import {createBranchZoom} from "./branch-zoom.mjs";
import {
  taskStatusLabel,
  taskCompactCI,
  agentProviderLabel,
  agentRunStatusLabel,
  agentFreshnessLabel,
  agentConnectionLabel,
  agentPhaseLabel,
  agentLocationLabel,
} from "./views.mjs";

const SVG_NS = "http://www.w3.org/2000/svg";
let nextDiagramId = 0;

function element(doc, name, className, text) {
  const node = doc.createElement(name);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function runSignature(run) {
  return [run.alias, run.provider, run.tool, run.location, run.runner, run.status,
    run.freshness, run.connection, run.phase].map(value => value ?? null);
}

function agentSignalText(run) {
  const connection = run.freshness === "fresh" && run.connection !== "connected"
    ? ` · ${agentConnectionLabel(run)}` : "";
  const status = run.freshness === "fresh" ? agentRunStatusLabel(run) : "";
  return `${agentProviderLabel(run.provider)} · ${agentLocationLabel(run)} / ${status || compactFreshnessLabel(run)}${connection}`;
}

function compactFreshnessLabel(run) {
  if (run.freshness === "disconnected") return "接続途絶";
  if (run.freshness === "expired") return "更新途絶";
  if (run.freshness === "awaiting-heartbeat") return "更新待ち";
  return agentFreshnessLabel(run);
}

function agentSignal(doc, run) {
  const signal = element(doc, "span", "branch-agent-line", agentSignalText(run));
  signal.dataset.freshness = run.freshness || "unknown";
  return signal;
}

function agentAccessibleText(run) {
  return [
    agentProviderLabel(run.provider),
    run.alias,
    run.tool || "ツール不明",
    agentLocationLabel(run),
    agentRunStatusLabel(run),
    agentFreshnessLabel(run),
    agentConnectionLabel(run),
    agentPhaseLabel(run),
  ].filter(Boolean).join("、");
}

function edgeCertainty(edge) {
  return edge?.certainty === "confirmed" || edge?.certainty === "candidate" ? edge.certainty : "unknown";
}

/**
 * Render the full prerequisite DAG into a bounded scroll region. The plot owns
 * its contents; task buttons are kept stable between clock-frame updates.
 */
export function createBranchDiagram(plot, onSelect) {
  if (!plot || typeof plot.append !== "function") throw new TypeError("Expected a branch plot element");
  const doc = plot.ownerDocument;
  const win = doc.defaultView;
  const canvas = element(doc, "div", "branch-canvas");
  const addedPlotClass = !plot.classList.contains("branch-plot");
  plot.classList.add("branch-plot");
  canvas.setAttribute("role", "group");
  canvas.setAttribute("aria-label", "タスクの依存関係図");

  const diagramId = ++nextDiagramId;
  const arrowId = `branch-arrow-${diagramId}`;
  const svg = doc.createElementNS(SVG_NS, "svg");
  svg.classList.add("branch-edges");
  svg.setAttribute("aria-hidden", "true");
  svg.setAttribute("focusable", "false");
  svg.setAttribute("preserveAspectRatio", "none");
  const defs = doc.createElementNS(SVG_NS, "defs");
  const marker = doc.createElementNS(SVG_NS, "marker");
  marker.setAttribute("id", arrowId);
  marker.setAttribute("viewBox", "0 0 10 10");
  marker.setAttribute("refX", "8");
  marker.setAttribute("refY", "5");
  marker.setAttribute("markerWidth", "7");
  marker.setAttribute("markerHeight", "7");
  marker.setAttribute("markerUnits", "userSpaceOnUse");
  marker.setAttribute("orient", "auto");
  const arrow = doc.createElementNS(SVG_NS, "path");
  arrow.setAttribute("d", "M 0 0 L 10 5 L 0 10 z");
  arrow.setAttribute("fill", "#6b6574");
  marker.append(arrow);
  defs.append(marker);
  svg.append(defs);
  canvas.append(svg);
  const zoom = createBranchZoom(plot, canvas);

  let catalog = null;
  let layout = null;
  let currentFrame = null;
  let selectedId = null;
  let routePadding = 0;
  let routeLeftPadding = 0;
  let scheduledFrame = null;
  let disposed = false;
  let restoringFocus = false;
  function focusWithoutRevealing(element) {
    restoringFocus = true;
    try { element.focus({preventScroll:true}); } finally { restoringFocus = false; }
  }
  const nodes = new Map();
  const edgePaths = new Map();
  const resizeObserver = win?.ResizeObserver ? new win.ResizeObserver(() => scheduleRoutes()) : null;

  const scheduleRoutes = () => {
    if (disposed || scheduledFrame !== null) return;
    if (win?.requestAnimationFrame) {
      scheduledFrame = win.requestAnimationFrame(() => {
        scheduledFrame = null;
        updateEdgeGeometry();
      });
    } else {
      scheduledFrame = win?.setTimeout(() => {
        scheduledFrame = null;
        updateEdgeGeometry();
      }, 16) ?? null;
    }
  };

  function makeNode(entry, task) {
    const button = element(doc, "button", "branch-node");
    button.type = "button";
    button.dataset.branchTask = String(task.id);
    button.setAttribute("aria-pressed", "false");
    const column = Number.isSafeInteger(entry.column) && entry.column >= 0 ? entry.column : 0;
    const row = Number.isSafeInteger(entry.row) && entry.row >= 0 ? entry.row : nodes.size;
    button.style.gridColumn = String(column + 1);
    button.style.gridRow = String(row + 1);

    const heading = element(doc, "span", "branch-node-heading");
    const accessibleIdentity = taskLabelText(task, catalog);
    const repositoryLine = element(doc, "span", "branch-node-repo hub-task-scope");
    repositoryLine.innerHTML = taskScopeHTML(task, catalog);
    const status = element(doc, "span", "branch-task-status");
    const structure = element(doc, "span", "branch-node-structure");
    const title = element(doc, "strong", "branch-node-title", task.title || "タイトル不明");
    structure.setAttribute("aria-hidden", "true");
    title.innerHTML = taskTitleHTML(task, catalog);
    heading.append(repositoryLine, title, status, structure);

    const signalGroup = element(doc, "span", "branch-agent-group");
    const signalHeadingRow = element(doc, "span", "branch-agent-heading-row");
    const signalHeading = element(doc, "span", "branch-agent-heading", "エージェント状況");
    const signalCount = element(doc, "span", "branch-agent-more");
    signalCount.setAttribute("aria-hidden", "true");
    const signalList = element(doc, "span", "branch-agent-list");
    signalHeadingRow.append(signalHeading, signalCount);
    signalGroup.append(signalHeadingRow, signalList);
    const ciLine = element(doc, "span", "branch-ci-line");
    const ciCount = element(doc, "span", "branch-ci-count");
    const bar = element(doc, "progress", "branch-ci-progress");
    bar.setAttribute("aria-hidden", "true");
    ciLine.append(ciCount, bar);
    button.append(heading, ciLine, signalGroup);
    button.title = accessibleIdentity;
    button.addEventListener("click", () => {
      // Explicit focus keeps touch activation and keyboard selection aligned.
      reveal(task.id, true);
      onSelect?.(task.id);
    });

    const record = {entry, task, button, status, structure, ciCount, bar, signalCount, signalList, signalSignature: null,
      identity: accessibleIdentity};
    nodes.set(task.id, record);
    if (resizeObserver) resizeObserver.observe(button);
    return button;
  }

  function updateNode(record, frame, activeId) {
    const facts = frame ? readTask(frame, record.task) : null;
    const kind = facts?.activity?.kind || "unknown";
    const working = kind === "active";
    const ci = facts?.ci;
    const checking = ci?.status === "running";
    const failed = ci?.status === "failure";
    const activityLabel = taskStatusLabel(kind);
    const {label: ciLabel, count, estimate} = taskCompactCI(facts);
    record.button.dataset.cardState = failed ? "failure" : checking ? "ci" : working ? "working" : "neutral";
    record.status.textContent = activityLabel;
    record.status.dataset.status = kind;
    record.ciCount.textContent = [ciLabel, count, estimate].filter(Boolean).join(" · ");
    record.bar.hidden = !ci?.progress;
    if (ci?.progress) {
      record.bar.max = ci.progress.total;
      record.bar.value = ci.progress.done;
    }

    record.button.setAttribute("aria-pressed", String(record.task.id === activeId));

    const runs = facts?.activity?.runs || [];
    const more = runs.length > 2 ? `ほか ${runs.length - 2} 件` : "";
    if (record.signalCount.textContent !== more) record.signalCount.textContent = more;
    record.signalCount.dataset.visible = String(Boolean(more));
    const signature = JSON.stringify([kind, runs.map(runSignature)]);
    if (signature !== record.signalSignature) {
      record.signalSignature = signature;
      if (!runs.length) {
        record.signalList.replaceChildren(element(doc, "span", "branch-agent-empty", "実行記録なし"));
      } else {
        record.signalList.replaceChildren(...runs.slice(0, 2).map(run => agentSignal(doc, run)));
      }
    }
    const agentDetails = runs.map(agentAccessibleText).join("。") || "実行記録なし";
    const structureText = record.structure.textContent ? `。${record.structure.textContent}` : "";
    const statusText = [activityLabel, ciLabel, count, estimate].filter(Boolean).join("。");
    record.button.setAttribute("aria-label", `${record.identity}。作業の観測、CI: ${statusText}${structureText}。エージェント: ${agentDetails}`);
  }

  function updateStructureCounts() {
    const incoming = new Map([...nodes.keys()].map(id => [id, 0]));
    const outgoing = new Map([...nodes.keys()].map(id => [id, 0]));
    for (const edge of layout?.edges || []) {
      if (edge.certainty !== "confirmed" || edge.from === null || edge.from === undefined ||
          !nodes.has(edge.from) || !nodes.has(edge.to)) continue;
      outgoing.set(edge.from, outgoing.get(edge.from) + 1);
      incoming.set(edge.to, incoming.get(edge.to) + 1);
    }
    for (const [id, record] of nodes) {
      const labels = [];
      if (outgoing.get(id) >= 2) labels.push(`${outgoing.get(id)}件に分岐`);
      if (incoming.get(id) >= 2) labels.push(`${incoming.get(id)}件が合流`);
      record.structure.textContent = labels.join(" · ");
      record.structure.hidden = labels.length === 0;
    }
  }

  function nodeGeometry(padding = routePadding, leftPadding = routeLeftPadding) {
    const canvasRect = canvas.getBoundingClientRect();
    const geometry = new Map();
    for (const [id, record] of nodes) {
      const rect = record.button.getBoundingClientRect();
      geometry.set(id, {
        x: (rect.left - canvasRect.left) / zoom.scale - leftPadding,
        y: (rect.top - canvasRect.top) / zoom.scale - padding,
        width: rect.width / zoom.scale,
        height: rect.height / zoom.scale,
      });
    }
    return {canvasRect, geometry};
  }

  function updateEdgeGeometry() {
    routeEdges();
    zoom.measure();
  }

  function routeEdges() {
    if (!layout || !layout.edges?.length || !nodes.size) return;
    const initial = nodeGeometry(routePadding, routeLeftPadding);
    if (initial.canvasRect.width <= 0 || initial.canvasRect.height <= 0) return;
    const routed = routeBranchEdges(layout, initial.geometry);
    if (!routed || routed.ok === false) {
      for (const path of edgePaths.values()) path.removeAttribute("d");
      return;
    }

    const nextPadding = Number.isFinite(routed.topPadding) ? Math.max(0, routed.topPadding) : 0;
    const nextLeftPadding = Number.isFinite(routed.leftPadding) ? Math.max(0, routed.leftPadding) : 0;
    if (Math.abs(nextPadding - routePadding) > 0.5 || Math.abs(nextLeftPadding - routeLeftPadding) > 0.5) {
      routePadding = nextPadding;
      routeLeftPadding = nextLeftPadding;
      canvas.style.paddingBlockStart = `${routePadding}px`;
      canvas.style.paddingInlineStart = `${routeLeftPadding}px`;
    }

    const measured = routePadding || routeLeftPadding ? nodeGeometry(routePadding, routeLeftPadding) : initial;
    const finalRoutes = routePadding || routeLeftPadding ? routeBranchEdges(layout, measured.geometry) : routed;
    if (!finalRoutes || finalRoutes.ok === false) return;
    const rect = canvas.getBoundingClientRect();
    svg.setAttribute("viewBox", `0 0 ${rect.width / zoom.scale} ${rect.height / zoom.scale}`);
    for (const edge of finalRoutes.edges || []) {
      const path = edgePaths.get(String(edge.id));
      if (path) path.setAttribute("d", typeof edge.path === "string" ? edge.path : "");
    }
  }

  function setGraph(nextCatalog, scoped) {
    const focusedId = doc.activeElement?.dataset?.branchTask;
    const priorScrollLeft = plot.scrollLeft;
    const priorScrollTop = plot.scrollTop;
    catalog = nextCatalog;
    let nextLayout;
    try {
      nextLayout = branchLayout(catalog, scoped);
    } catch (_error) {
      nextLayout = {ok:false, nodes:[], edges:[], columns:0, rows:0};
    }
    layout = nextLayout || {ok:false, nodes:[], edges:[], columns:0, rows:0};
    routePadding = 0;
    routeLeftPadding = 0;
    canvas.style.paddingBlockStart = "0px";
    canvas.style.paddingInlineStart = "0px";
    nodes.clear();
    edgePaths.clear();
    if (resizeObserver) {
      resizeObserver.disconnect();
      resizeObserver.observe(plot);
      resizeObserver.observe(canvas);
      resizeObserver.observe(zoom.controls);
    }
    svg.replaceChildren(defs);
    canvas.replaceChildren(svg);

    const entries = layout.ok === false ? [] : (Array.isArray(layout.nodes) ? layout.nodes : []);
    const columns = Math.max(1, Number.isSafeInteger(layout.columns) ? layout.columns : 1);
    const rows = Math.max(1, Number.isSafeInteger(layout.rows) ? layout.rows : entries.length);
    canvas.style.gridTemplateColumns = `repeat(${columns}, var(--branch-node-width))`;
    canvas.style.gridTemplateRows = `repeat(${rows}, minmax(var(--branch-row-min), 1fr))`;

    if (!entries.length) {
      const message = layout.ok === false ? "依存関係を表示できません" : "表示できるタスクはありません";
      canvas.append(element(doc, "p", "branch-empty", message));
      zoom.restore();
      return;
    }

    for (const entry of entries) {
      const task = entry.task || catalog?.byId?.get(entry.id);
      if (!task || task.id === undefined || nodes.has(task.id)) continue;
      canvas.append(makeNode(entry, task));
    }
    updateStructureCounts();
    for (const edge of layout.edges || []) {
      const path = doc.createElementNS(SVG_NS, "path");
      path.classList.add("branch-edge");
      path.dataset.from = edge.from === null || edge.from === undefined ? "" : String(edge.from);
      path.dataset.to = edge.to === null || edge.to === undefined ? "" : String(edge.to);
      path.dataset.certainty = edgeCertainty(edge);
      path.setAttribute("marker-end", `url(#${arrowId})`);
      svg.append(path);
      edgePaths.set(String(edge.id), path);
    }

    zoom.restore();
    plot.scrollLeft = priorScrollLeft;
    plot.scrollTop = priorScrollTop;
    if (focusedId && nodes.has(focusedId)) {
      focusWithoutRevealing(nodes.get(focusedId).button);
    }
    if (currentFrame) update(currentFrame, selectedId);
    scheduleRoutes();
  }

  function update(frame, id) {
    currentFrame = frame;
    selectedId = id ?? null;
    for (const record of nodes.values()) updateNode(record, frame, selectedId);
  }

  // Native focus order handles disabled/hidden nodes and leaving the diagram.
  // Reveal only inside the plot; the browser remains responsible for page scroll.
  function revealFocusedNode(event) {
    if (!restoringFocus && event.target.matches('button[data-branch-task]')) zoom.revealNode(event.target);
  }
  plot.addEventListener('focusin', revealFocusedNode);

  function reveal(id, focus = false) {
    const record = nodes.get(id);
    if (!record) return false;
    // Resolve router-reserved canvas offsets before revealing so the padding
    // cannot shift the selected card just outside the plot after scrolling.
    updateEdgeGeometry();
    if (focus) record.button.focus({preventScroll:true});
    zoom.revealNode(record.button);
    scheduleRoutes();
    return true;
  }

  function restorePosition(id, left, top, focus, zoomState) {
    updateEdgeGeometry();
    zoom.restore(zoomState);
    plot.scrollLeft = left;
    plot.scrollTop = top;
    if (!focus) return;
    // Panning away from the selected task is intentional. Focusing the
    // scroll region lets the reader continue exploring the visible branch.
    const button = nodes.get(id)?.button;
    const box = button?.getBoundingClientRect();
    const bounds = plot.getBoundingClientRect();
    const visible = box && box.width > 0 && box.height > 0 &&
      box.right > bounds.left && box.left < bounds.right && box.bottom > bounds.top && box.top < bounds.bottom;
    focusWithoutRevealing(visible ? button : plot);
  }

  function dispose() {
    if (disposed) return;
    disposed = true;
    if (resizeObserver) resizeObserver.disconnect();
    if (scheduledFrame !== null) {
      if (win?.cancelAnimationFrame) win.cancelAnimationFrame(scheduledFrame);
      else win?.clearTimeout(scheduledFrame);
      scheduledFrame = null;
    }
    plot.removeEventListener('focusin', revealFocusedNode);
    zoom.dispose();
    if (addedPlotClass) plot.classList.remove("branch-plot");
    nodes.clear();
    edgePaths.clear();
  }

  return {setGraph, update, reveal, restorePosition, zoomState:zoom.snapshot, dispose};
}
