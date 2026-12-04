import { buildPrerequisiteGraph } from "../domain/graph.mjs";

const isText = value => typeof value === "string" && value.trim().length > 0;
const compareText = (left, right) => left < right ? -1 : left > right ? 1 : 0;

function invalid(code) {
  return { ok: false, code };
}

function taskOrder(left, right) {
  return compareText(left.code, right.code) || compareText(left.id, right.id);
}

function validateCatalog(catalog) {
  if (!catalog || !(catalog.byId instanceof Map) || !Array.isArray(catalog.edges) ||
      (catalog.repos !== undefined && !(catalog.repos instanceof Map))) {
    return invalid("catalog-shape");
  }
  if (catalog.byId.size === 0) {
    return catalog.edges.length === 0 ? { ok: true } : invalid("catalog-shape");
  }

  const firstTask = catalog.byId.values().next().value;
  const result = buildPrerequisiteGraph(catalog, firstTask);
  return result.ok ? { ok: true } : invalid(result.code);
}

function scopeIds(scoped, catalog) {
  if (!Array.isArray(scoped)) return invalid("scope-data");
  const ids = [];
  const seen = new Set();
  for (const item of scoped) {
    const id = typeof item === "string" ? item : item && typeof item === "object" ? item.id : null;
    if (!isText(id) || !catalog.byId.has(id)) return invalid("scope-task");
    if (seen.has(id)) return invalid("scope-duplicate");
    seen.add(id);
    ids.push(id);
  }
  return { ok: true, ids, set: seen };
}

function validGridGeometry(layout, rects) {
  const columns = new Map();
  for (const node of layout.nodes) {
    if (!Number.isInteger(node.row) || node.row < 0) return null;
    if (!columns.has(node.column)) columns.set(node.column, []);
    columns.get(node.column).push({ node, rect: rects.get(node.id) });
  }
  let previous = null;
  const bounds = new Map();
  for (let column = 0; column < layout.columns; column++) {
    const members = columns.get(column) || [];
    if (!members.length) return null;
    members.sort((left, right) => left.node.row - right.node.row || compareText(left.node.id, right.node.id));
    const first = members[0].rect;
    let priorBottom = -Infinity;
    for (const [index, member] of members.entries()) {
      const { rect } = member;
      if (member.node.row !== index || Math.abs(rect.x - first.x) > 0.01 ||
          Math.abs(rect.width - first.width) > 0.01 || rect.y < priorBottom) {
        return null;
      }
      priorBottom = rect.bottom;
    }
    const current = { left: first.x, right: first.right };
    if (previous && current.left <= previous.right) return null;
    bounds.set(column, current);
    previous = current;
  }
  return bounds;
}

function portPoints(edges, nodeField, endpoint, rects) {
  const byNode = new Map();
  for (const edge of edges) {
    const id = edge[nodeField];
    if (id === null) continue;
    if (!byNode.has(id)) byNode.set(id, []);
    byNode.get(id).push(edge);
  }
  for (const members of byNode.values()) members.sort((left, right) => compareText(left.id, right.id));
  const points = new Map();
  for (const [id, members] of byNode) {
    const rect = rects.get(id);
    members.forEach((edge, index) => {
      const fraction = (index + 1) / (members.length + 1);
      const y = rect.y + rect.height * (PORT_INSET + fraction * (1 - PORT_INSET * 2));
      points.set(edge.id, { x: endpoint === "right" ? rect.right : rect.x, y });
    });
  }
  return points;
}

function distributePorts(edges, nodeField, endpoint, rects) {
  return portPoints(edges, nodeField, endpoint, rects);
}

/* Kept as a named helper for the routing contract's endpoint terminology. */
/**
 * Lay out the scoped prerequisite DAG without DOM or activity-state inputs.
 * Columns are longest resolved dependency depth; candidate links affect shape,
 * but their certainty and satisfaction remain unchanged on the returned edges.
 */
export function branchLayout(catalog, scoped) {
  const valid = validateCatalog(catalog);
  if (!valid.ok) return valid;
  const scope = scopeIds(scoped, catalog);
  if (!scope.ok) return scope;
  if (!scope.ids.length) {
    return { ok: true, nodes: [], edges: [], columns: 0, rows: 0 };
  }

  const tasks = scope.ids.map(id => catalog.byId.get(id)).sort(taskOrder);
  const inScopeEdges = catalog.edges.filter(edge => scope.set.has(edge.to) &&
    (edge.from === null || scope.set.has(edge.from)));
  const resolvedEdges = inScopeEdges.filter(edge => edge.from !== null);
  const indegree = new Map(tasks.map(task => [task.id, 0]));
  const outgoing = new Map(tasks.map(task => [task.id, []]));
  const incoming = new Map(tasks.map(task => [task.id, []]));
  for (const edge of resolvedEdges) {
    indegree.set(edge.to, indegree.get(edge.to) + 1);
    outgoing.get(edge.from).push(edge);
    incoming.get(edge.to).push(edge.from);
  }

  const ready = tasks.filter(task => indegree.get(task.id) === 0).sort(taskOrder);
  const columnsById = new Map(tasks.map(task => [task.id, 0]));
  const topological = [];
  for (let cursor = 0; cursor < ready.length; cursor++) {
    const task = ready[cursor];
    topological.push(task);
    for (const edge of outgoing.get(task.id)) {
      columnsById.set(edge.to, Math.max(columnsById.get(edge.to), columnsById.get(task.id) + 1));
      const left = indegree.get(edge.to) - 1;
      indegree.set(edge.to, left);
      if (left === 0) ready.push(catalog.byId.get(edge.to));
    }
  }
  if (topological.length !== tasks.length) return invalid("cycle");

  const grouped = new Map();
  for (const task of tasks) {
    const column = columnsById.get(task.id);
    if (!grouped.has(column)) grouped.set(column, []);
    grouped.get(column).push(task);
  }

  const rowById = new Map();
  let rowCount = 0;
  const columnCount = Math.max(...columnsById.values()) + 1;
  const nodes = [];
  for (let column = 0; column < columnCount; column++) {
    const members = grouped.get(column) || [];
    // Parent-row barycentres keep descendants of a split adjacent. Stable task
    // identity breaks ties, so siblings retain their order between renders.
    const parentMean = task => {
      const rows = incoming.get(task.id).map(id => rowById.get(id)).filter(Number.isInteger);
      return rows.length ? rows.reduce((sum, row) => sum + row, 0) / rows.length : -1;
    };
    const parentMeanById = new Map(members.map(task => [task.id, parentMean(task)]));
    members.sort((left, right) => {
      return parentMeanById.get(left.id) - parentMeanById.get(right.id) || taskOrder(left, right);
    });
    rowCount = Math.max(rowCount, members.length);
    members.forEach((task, row) => {
      rowById.set(task.id, row);
      nodes.push({ task, id: task.id, column, row });
    });
  }

  const nodeById = new Map(nodes.map(node => [node.id, node]));
  const edges = inScopeEdges.sort((left, right) => compareText(left.id, right.id)).map(edge => {
    const target = nodeById.get(edge.to);
    const source = edge.from === null ? null : nodeById.get(edge.from);
    return {
      ...edge,
      sourceNodeId: source?.id ?? null,
      targetNodeId: target.id,
      sourceColumn: source?.column ?? null,
      targetColumn: target.column,
      span: source ? target.column - source.column : null,
      missingSource: edge.from === null,
    };
  });

  return { ok: true, nodes, edges, columns: columnCount, rows: rowCount };
}

const ROUTE_MARGIN = 16;
const ROUTE_TRACK_GAP = 12;
const UNKNOWN_STUB_LENGTH = 18;
const ROUTE_TOP_INSET = 6;
const PORT_INSET = 0.18;

function point(value) {
  const rounded = Math.round(value * 100) / 100;
  return Object.is(rounded, -0) ? "0" : String(rounded);
}

function rectangle(value) {
  if (!value || typeof value !== "object" ||
      ![value.x, value.y, value.width, value.height].every(Number.isFinite) ||
      value.width <= 0 || value.height <= 0) return null;
  return { x: value.x, y: value.y, width: value.width, height: value.height,
    right: value.x + value.width, bottom: value.y + value.height };
}

function readGeometry(geometry, id) {
  if (geometry instanceof Map) return geometry.get(id);
  if (geometry && typeof geometry === "object" && Object.hasOwn(geometry, id)) return geometry[id];
  return undefined;
}

/**
 * Route layout edges over measured canvas-local node rectangles. Skip-stage
 * links use separate tracks above every node; `topPadding` and `leftPadding`
 * are applied to every returned path and must also offset the node canvas.
 */
export function routeBranchEdges(layout, geometry) {
  if (!layout || layout.ok !== true || !Array.isArray(layout.nodes) || !Array.isArray(layout.edges) ||
      !Number.isInteger(layout.columns) || !Number.isInteger(layout.rows)) return invalid("layout-shape");

  const rects = new Map();
  for (const node of layout.nodes) {
    if (!node || !isText(node.id) || !Number.isInteger(node.column) || node.column < 0 || node.column >= layout.columns) {
      return invalid("layout-node");
    }
    const rect = rectangle(readGeometry(geometry, node.id));
    if (!rect) return invalid("geometry-node");
    rects.set(node.id, rect);
  }
  const columnBounds = validGridGeometry(layout, rects);
  if (!columnBounds) return invalid("geometry-grid");

  const validEdges = [];
  for (const edge of layout.edges) {
    if (!edge || !isText(edge.id) || !rects.has(edge.targetNodeId) ||
        (edge.sourceNodeId !== null && !rects.has(edge.sourceNodeId))) return invalid("layout-edge");
    validEdges.push(edge);
  }
  const skipEdges = validEdges.filter(edge => edge.sourceNodeId !== null && edge.span > 1)
    .sort((left, right) => compareText(left.id, right.id));
  const topPadding = skipEdges.length ? ROUTE_TOP_INSET + ROUTE_MARGIN + skipEdges.length * ROUTE_TRACK_GAP : 0;
  const missingSourceEdges = validEdges.filter(edge => edge.sourceNodeId === null);
  const leftPadding = missingSourceEdges.length ? UNKNOWN_STUB_LENGTH + 4 : 0;
  const sourcePorts = distributePorts(validEdges, "sourceNodeId", "right", rects);
  const targetPorts = distributePorts(validEdges, "targetNodeId", "left", rects);
  const minTop = layout.nodes.length ? Math.min(...layout.nodes.map(node => rects.get(node.id).y)) : 0;
  const skipIndex = new Map(skipEdges.map((edge, index) => [edge.id, index]));

  const edges = validEdges.map(edge => {
    const target = rects.get(edge.targetNodeId);
    const targetPort = targetPorts.get(edge.id);
    const tx = targetPort.x + leftPadding;
    const ty = targetPort.y + topPadding;
    let path;

    if (edge.sourceNodeId === null) {
      const priorBounds = edge.targetColumn > 0 ? columnBounds.get(edge.targetColumn - 1) : null;
      if (priorBounds && target.x - priorBounds.right < UNKNOWN_STUB_LENGTH) return null;
      const sx = target.x - UNKNOWN_STUB_LENGTH + leftPadding;
      path = `M ${point(sx)} ${point(ty)} H ${point(tx)}`;
    } else {
      const source = rects.get(edge.sourceNodeId);
      const sourcePort = sourcePorts.get(edge.id);
      const sx = sourcePort.x + leftPadding;
      const sy = sourcePort.y + topPadding;
      if (target.x <= source.right) return null;
      if (edge.span === 1) {
        const gap = target.x - source.right;
        const firstControl = source.right + gap / 3 + leftPadding;
        const secondControl = target.x - gap / 3 + leftPadding;
        path = `M ${point(sx)} ${point(sy)} C ${point(firstControl)} ${point(sy)} ${point(secondControl)} ${point(ty)} ${point(tx)} ${point(ty)}`;
      } else if (edge.span > 1) {
        const sourceBounds = columnBounds.get(edge.sourceColumn);
        const nextBounds = columnBounds.get(edge.sourceColumn + 1);
        const priorTargetBounds = columnBounds.get(edge.targetColumn - 1);
        const targetBounds = columnBounds.get(edge.targetColumn);
        if (!sourceBounds || !nextBounds || !priorTargetBounds || !targetBounds) return null;
        const exitX = (sourceBounds.right + nextBounds.left) / 2 + leftPadding;
        const entryX = (priorTargetBounds.right + targetBounds.left) / 2 + leftPadding;
        const track = skipIndex.get(edge.id);
        const trackY = minTop + topPadding - ROUTE_MARGIN - (track + 1) * ROUTE_TRACK_GAP;
        path = `M ${point(sx)} ${point(sy)} H ${point(exitX)} V ${point(trackY)} H ${point(entryX)} V ${point(ty)} H ${point(tx)}`;
      } else {
        return null;
      }
    }
    return { ...edge, path };
  });

  if (edges.some(edge => edge === null)) return invalid("geometry-route");
  return { ok: true, edges, topPadding, leftPadding };
}
