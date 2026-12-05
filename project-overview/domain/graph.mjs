const CERTAINTY = new Set(["confirmed", "candidate", "unknown"]);
const SATISFACTION = new Set([true, false, null]);

const isText = value => typeof value === "string" && value.trim().length > 0;

function invalid(code) {
  return { ok: false, code };
}

function edgeCounts(edges) {
  const counts = {
    total: edges.length,
    confirmed: 0,
    candidate: 0,
    unknown: 0,
    satisfied: 0,
    incomplete: 0,
    readinessUnknown: 0,
  };
  for (const edge of edges) {
    counts[edge.certainty]++;
    if (edge.certainty !== "confirmed") continue;
    if (edge.satisfied === true) counts.satisfied++;
    else if (edge.satisfied === false) counts.incomplete++;
    else counts.readinessUnknown++;
  }
  return counts;
}

/**
 * Validate the prerequisite catalog and return the selected task's direct routes.
 * Candidate and unknown edges remain visible, but only confirmed edges carry a
 * satisfaction state. All resolved edges participate in cycle detection so a
 * tentative relationship can never hide malformed graph data.
 */
export function buildPrerequisiteGraph(catalog, selected) {
  if (!catalog || !(catalog.byId instanceof Map) || !Array.isArray(catalog.edges) ||
      (catalog.repos !== undefined && !(catalog.repos instanceof Map))) {
    return invalid("catalog-shape");
  }
  const tasks = [...catalog.byId.entries()];
  if (!tasks.length) return invalid("no-roots");

  for (const [key, task] of tasks) {
    if (!isText(key) || !task || task.id !== key || !isText(task.id) ||
        !isText(task.code) || !isText(task.title) || typeof task.edgesKnown !== "boolean" ||
        (task.gitBranch !== undefined && task.gitBranch !== null && typeof task.gitBranch !== "string")) {
      return invalid("task-data");
    }
  }

  const edgeIds = new Set();
  const relationships = new Set();
  const incoming = new Map(tasks.map(([id]) => [id, []]));
  const outgoing = new Map(tasks.map(([id]) => [id, []]));
  const hasIncoming = new Set();
  const indegree = new Map(tasks.map(([id]) => [id, 0]));
  const outgoingIds = new Map(tasks.map(([id]) => [id, []]));

  for (const edge of catalog.edges) {
    if (!edge || !isText(edge.id) || edgeIds.has(edge.id) ||
        edge.kind !== "prerequisite" || !CERTAINTY.has(edge.certainty) ||
        !SATISFACTION.has(edge.satisfied) || !isText(edge.source) ||
        (edge.reason !== undefined && edge.reason !== null && typeof edge.reason !== "string") ||
        !isText(edge.to) || !incoming.has(edge.to) ||
        (edge.from !== null && (!isText(edge.from) || !outgoing.has(edge.from))) ||
        (edge.from === null && edge.certainty !== "unknown") ||
        (edge.certainty !== "confirmed" && edge.satisfied !== null) ||
        (edge.from !== null && edge.from === edge.to)) {
      return invalid("edge-data");
    }
    const relationship = JSON.stringify([edge.from, edge.to]);
    if (relationships.has(relationship)) return invalid("duplicate-edge");
    relationships.add(relationship);
    edgeIds.add(edge.id);
    incoming.get(edge.to).push(edge);
    hasIncoming.add(edge.to);
    if (edge.from === null) continue;
    outgoing.get(edge.from).push(edge);
    indegree.set(edge.to, indegree.get(edge.to) + 1);
    outgoingIds.get(edge.from).push(edge.to);
  }

  const roots = tasks.map(([, task]) => task).filter(task => !hasIncoming.has(task.id));
  if (!roots.length) return invalid("no-roots");

  // Kahn's algorithm validates the full catalog, including candidate links.
  const ready = tasks.map(([id]) => id).filter(id => indegree.get(id) === 0).sort();
  let visited = 0;
  while (ready.length) {
    const id = ready.shift();
    visited++;
    for (const next of outgoingIds.get(id)) {
      const left = indegree.get(next) - 1;
      indegree.set(next, left);
      if (left === 0) {
        ready.push(next);
        ready.sort();
      }
    }
  }
  if (visited !== tasks.length) return invalid("cycle");

  if (!selected || !isText(selected.id) || !catalog.byId.has(selected.id)) {
    return invalid("selected-task");
  }
  const selectedTask = catalog.byId.get(selected.id);
  const before = incoming.get(selectedTask.id);
  const after = outgoing.get(selectedTask.id);
  return {
    ok: true,
    selected: selectedTask,
    roots,
    topologicalCount: visited,
    before,
    after,
    counts: {
      before: edgeCounts(before),
      after: edgeCounts(after),
    },
  };
}
