import test from "node:test";
import assert from "node:assert/strict";
import { tasks, edges, repositories } from "./demo.mjs";
import { branchLayout, routeBranchEdges } from "./ui/branch-layout.mjs";

const catalog = {
  edges,
  byId: new Map(tasks.map(task => [task.id, task])),
  repos: new Map(repositories.map(repository => [repository.id, repository])),
};

const task = id => catalog.byId.get(id);
const scoped = projectId => tasks.filter(item => item.projectId === projectId);
const identity = nodes => nodes.map(node => [node.id, node.column, node.row]);

function taskRecord(id, projectId = "project") {
  return { id, code: id, title: `Task ${id}`, projectId, edgesKnown: true };
}

function prerequisite(id, from, to, certainty = "confirmed", satisfied = certainty === "confirmed" ? true : null) {
  return { id, from, to, kind: "prerequisite", certainty, satisfied, source: "fixture" };
}

function rectangularGrid(layout, { x = 40, columnGap = 80, width = 180, y = 20, rowGap = 96, height = 64 } = {}) {
  return new Map(layout.nodes.map(node => [node.id, {
    x: x + node.column * (width + columnGap),
    y: y + node.row * rowGap,
    width,
    height,
  }]));
}

test("Hub split siblings share a stage, joins retain both incoming edges, and isolated nodes remain scoped", () => {
  const layout = branchLayout(catalog, scoped("hub"));
  assert.equal(layout.ok, true);
  const byId = new Map(layout.nodes.map(node => [node.id, node]));
  assert.equal(byId.get("HUB-021").column, 0);
  assert.equal(byId.get("HUB-024").column, 1);
  assert.equal(byId.get("HUB-026").column, 1);
  assert.notEqual(byId.get("HUB-024").row, byId.get("HUB-026").row);
  assert.equal(byId.get("HUB-025").column, 2);
  assert.equal(byId.get("HUB-028").column, 0);
  assert.deepEqual(layout.edges.filter(edge => edge.to === "HUB-025").map(edge => edge.from), ["HUB-024", "HUB-026"]);
  assert.equal(layout.nodes.length, 6);
  assert.ok(layout.edges.some(edge => edge.from === null && edge.to === "HUB-028" && edge.missingSource));
});

test("candidate and confirmed links both position the scoped DAG without merging their meaning", () => {
  const paperId = "task:viewer:paper:pr:126";
  const layout = branchLayout(catalog, scoped("viewer"));
  assert.equal(layout.ok, true);
  const byId = new Map(layout.nodes.map(node => [node.id, node]));
  assert.equal(byId.get("task:viewer:sim:pr:122").column, 0);
  assert.equal(byId.get("task:viewer:device:pr:122").column, 1);
  assert.equal(byId.get(paperId).column, 2);
  assert.ok(layout.edges.some(edge => edge.certainty === "candidate" && edge.satisfied === null));
  assert.equal(layout.nodes.some(node => node.id === "HUB-021"), false);
});

test("layout order is stable across scope and edge input order", () => {
  const first = branchLayout(catalog, scoped("viewer"));
  const reversedCatalog = { ...catalog, edges: [...catalog.edges].reverse() };
  const second = branchLayout(reversedCatalog, scoped("viewer").reverse());
  assert.deepEqual(identity(second.nodes), identity(first.nodes));
  assert.deepEqual(second.edges.map(edge => edge.id), first.edges.map(edge => edge.id));
});

test("scope boundaries omit crossing edges and an empty scope is a valid empty layout", () => {
  const a = taskRecord("A", "one");
  const b = taskRecord("B", "two");
  const smallCatalog = { byId: new Map([[a.id, a], [b.id, b]]), edges: [prerequisite("a-b", "A", "B")] };
  const onlyB = branchLayout(smallCatalog, [b]);
  assert.equal(onlyB.ok, true);
  assert.deepEqual(onlyB.edges, []);
  assert.deepEqual(identity(onlyB.nodes), [["B", 0, 0]]);
  assert.deepEqual(branchLayout(smallCatalog, []).nodes, []);
  assert.deepEqual(branchLayout({ byId: new Map(), edges: [] }, []).nodes, []);
});

test("invalid catalogs and invalid scopes fail closed", () => {
  const malformed = { ...catalog, edges: [{ ...edges[0], to: "missing-task" }] };
  assert.deepEqual(branchLayout(malformed, scoped("hub")), { ok: false, code: "edge-data" });
  assert.deepEqual(branchLayout(catalog, [task("HUB-021"), task("HUB-021")]), {
    ok: false, code: "scope-duplicate",
  });
  assert.deepEqual(branchLayout(catalog, [{ id: "outside" }]), { ok: false, code: "scope-task" });
  assert.deepEqual(branchLayout(catalog, null), { ok: false, code: "scope-data" });
});

test("skip-stage edges receive separate safe tracks and reserve canvas space", () => {
  const a = taskRecord("A");
  const b = taskRecord("B");
  const c = taskRecord("C");
  const skipCatalog = {
    byId: new Map([[a.id, a], [b.id, b], [c.id, c]]),
    edges: [
      prerequisite("ab", "A", "B"),
      prerequisite("bc", "B", "C"),
      prerequisite("ac", "A", "C"),
    ],
  };
  const layout = branchLayout(skipCatalog, [a, b, c]);
  assert.equal(layout.ok, true);
  const geometry = rectangularGrid(layout);
  const routes = routeBranchEdges(layout, geometry);
  assert.equal(routes.ok, true);
  assert.equal(routes.leftPadding, 0);
  assert.equal(routes.topPadding, 34);
  const skip = routes.edges.find(edge => edge.id === "ac");
  assert.equal(skip.span, 2);
  assert.match(skip.path, / H .* V .* H .* V /);
  const routeY = Number(skip.path.match(/ V ([\d.-]+) H /)[1]);
  assert.equal(routeY, geometry.get("A").y + 6);
  assert.ok(routeY < geometry.get("A").y + routes.topPadding);
  assert.ok(routes.edges.every(edge => /\d/.test(edge.path)));
});

test("unknown dependency stubs have arrow-ready endpoints and reserve left padding", () => {
  const root = taskRecord("ROOT");
  const child = taskRecord("CHILD");
  const stubCatalog = {
    byId: new Map([[root.id, root], [child.id, child]]),
    edges: [
      prerequisite("root-child", "ROOT", "CHILD"),
      prerequisite("unknown-child", null, "CHILD", "unknown", null),
    ],
  };
  const layout = branchLayout(stubCatalog, [root, child]);
  const routes = routeBranchEdges(layout, rectangularGrid(layout));
  assert.equal(routes.ok, true);
  assert.equal(routes.leftPadding, 22);
  const stub = routes.edges.find(edge => edge.missingSource);
  assert.match(stub.path, /^M [\d.-]+ [\d.-]+ H [\d.-]+$/);
  assert.ok(Number(stub.path.match(/^M ([\d.-]+)/)[1]) < Number(stub.path.match(/ H ([\d.-]+)$/)[1]));
});

test("routing rejects missing or non-grid geometry rather than returning colliding paths", () => {
  const layout = branchLayout(catalog, scoped("hub"));
  assert.deepEqual(routeBranchEdges(layout, new Map()), { ok: false, code: "geometry-node" });
  const geometry = rectangularGrid(layout);
  geometry.set("HUB-026", { ...geometry.get("HUB-026"), x: geometry.get("HUB-026").x + 10 });
  assert.deepEqual(routeBranchEdges(layout, geometry), { ok: false, code: "geometry-grid" });
});
