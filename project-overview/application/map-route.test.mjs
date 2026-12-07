import test from "node:test";
import assert from "node:assert/strict";
import {projects, tasks} from "../demo.mjs";
import {readMapRoute} from "./map-route.mjs";

const resolve = search => readMapRoute(new URLSearchParams(search), tasks, projects);
const viewerTask = "task:viewer:sim:pr:122";
const firstViewerTask = tasks.find(task => task.projectId === "viewer").id;

test("overview task routes use one canonical project-owned detail mode", () => {
  const route = resolve(`project=viewer&view=overview&mode=task&task=${encodeURIComponent(viewerTask)}`);
  assert.deepEqual(route, {project:"viewer", task:viewerTask, view:"overview", mode:"task"});
  assert.deepEqual(Object.keys(route).sort(), ["mode", "project", "task", "view"]);
});

test("legacy task links normalize to overview detail while project pages stay project-wide", () => {
  const legacy = resolve(`project=viewer&view=progress&scope=task&task=${encodeURIComponent(viewerTask)}`);
  assert.deepEqual(legacy, {project:"viewer", task:viewerTask, view:"overview", mode:"task"});

  const relations = resolve(`project=viewer&view=relations&task=${encodeURIComponent(viewerTask)}`);
  assert.deepEqual(relations, {project:"viewer", task:viewerTask, view:"overview", mode:"task"});

  const projectPage = resolve(`project=viewer&view=progress&task=${encodeURIComponent(viewerTask)}`);
  assert.deepEqual(projectPage, {project:"viewer", task:viewerTask, view:"progress", mode:"list"});
});

test("the retired Agents route follows ordinary invalid-view handling", () => {
  const query = "project=viewer&scope=task&task=" + encodeURIComponent(viewerTask);
  const invalid = resolve(query + "&view=invalid");
  assert.equal(invalid.mode, "branch");
  assert.deepEqual(resolve(query + "&view=agents"), invalid);
});

test("legacy progress branch opens the graph unless the bookmark was task-scoped", () => {
  const selected = resolve(`project=viewer&view=progress&mode=branch&task=${encodeURIComponent(viewerTask)}`);
  assert.deepEqual(selected, {project:"viewer", task:viewerTask, view:"overview", mode:"branch"});

  const scoped = resolve(`project=viewer&view=progress&mode=branch&scope=task&task=${encodeURIComponent(viewerTask)}`);
  assert.deepEqual(scoped, {project:"viewer", task:viewerTask, view:"overview", mode:"task"});
});

test("legacy task pages without an ID keep their first in-project task selection", () => {
  const route = resolve("project=viewer&view=progress&scope=task");
  assert.deepEqual(route, {project:"viewer", task:firstViewerTask, view:"overview", mode:"task"});

  const bareRelations = resolve("view=relations");
  assert.equal(bareRelations.project, "hub");
  assert.equal(bareRelations.view, "overview");
  assert.equal(bareRelations.mode, "task");
  assert.equal(bareRelations.task, tasks.find(task => task.projectId === "hub").id);
});

test("invalid or cross-project task detail falls back to the requested project's graph", () => {
  const invalid = resolve("project=viewer&view=overview&mode=task&task=missing-task");
  const empty = resolve("project=viewer&view=overview&mode=task&task=");
  const crossProject = resolve("project=viewer&view=overview&mode=task&task=HUB-024");

  for (const route of [invalid, empty, crossProject]) {
    assert.equal(route.project, "viewer");
    assert.equal(route.view, "overview");
    assert.equal(route.mode, "branch");
    assert.ok(tasks.some(task => task.id === route.task && task.projectId === "viewer"));
    assert.notEqual(route.task, "HUB-024");
  }
});
