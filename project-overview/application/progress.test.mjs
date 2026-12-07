import assert from "node:assert/strict";
import {readFileSync, readdirSync} from "node:fs";
import test from "node:test";
import {demoFrame, projects, repositories, tasks, edges} from "../demo.mjs";
import {overviewSnapshot, prepareFrame, readTask} from "./progress.mjs";

test("browser and HTTP read the same task by UID without changing the input frame", () => {
  const frame = demoFrame(40);
  const before = JSON.stringify(frame);
  const prepared = prepareFrame(frame, tasks);
  const snapshot = overviewSnapshot(frame, {projects, repositories, tasks, edges});
  assert.deepEqual(snapshot.projects, projects.map(({id, name, origin}) => ({id, name, origin})));
  for (const task of tasks) {
    const row = snapshot.tasks.find(item => item.id === task.id);
    const facts = readTask(prepared, task);
    assert.deepEqual([row.activity, row.actions, row.review], [facts.activity, facts.actions, facts.review]);
  }
  assert.equal(JSON.stringify(frame), before);
  assert.deepEqual(demoFrame(40), frame);
  const hub = snapshot.tasks.find(task => task.id === "HUB-024");
  assert.equal(hub.actions.source, "GitHub Actions");
  assert.ok(hub.actions.checkName);
  assert.ok(hub.review.observedAt < hub.actions.observedAt);
  assert.ok(!("agentRegistry" in snapshot));
});

test("domain modules depend only on domain code and presentation consumes projections", () => {
  const domainDir = new URL("../domain/", import.meta.url);
  for (const name of readdirSync(domainDir).filter(name => name.endsWith(".mjs"))) {
    const source = readFileSync(new URL(name, domainDir), "utf8");
    assert.doesNotMatch(source, /\b(document|window|fetch)\s*(?:\.|\()/);
    for (const [,path] of source.matchAll(/\b(?:from|import)\s+["']([^"']+)["']/g)) {
      assert.ok(path.startsWith("./") && !path.includes(".."), name + " imports " + path);
    }
  }
  const uiViews = readFileSync(new URL("../ui/views.mjs", import.meta.url), "utf8");
  assert.match(uiViews, /application\/progress\.mjs/);
  assert.doesNotMatch(uiViews, /\.harness\b|\.agentRegistry\b|\.githubActions\b|\.githubReviews\b/);
  const adapter = readFileSync(new URL("../adapters/synthetic.mjs", import.meta.url), "utf8");
  assert.doesNotMatch(adapter, /from\s+["'][^"']*(?:application|ui|server)[/\.]/);
});
