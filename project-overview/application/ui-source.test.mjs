import assert from "node:assert/strict";
import test from "node:test";
import {createUiSource, watchUiSource} from "./ui-source.mjs";

const projectId = "hub-project-" + "a".repeat(64);
const local = {version:1, source:"local", catalog:{
  projects:[{id:projectId, name:"Stored project", origin:{kind:"hub"}}],
  tasks:[{id:"stored-task", title:"Stored task", projectId, hubTaskId:"stored-task", ledgerStatus:"未確認"}],
}};

function browser(reply, {protocol = "http:"} = {}) {
  const calls = [];
  let clock = 1_000;
  const win = {
    location:{protocol, origin:"http://localhost:4173", href:`${protocol === "file:" ? "file:///tmp" : "http://localhost:4173/project"}/work.html?view=search`},
    Date:{now:() => clock}, performance:{now:() => clock},
    async fetch(...args) { calls.push(args); return typeof reply === "function" ? reply() : reply; },
  };
  return {win, calls, setClock:value => { clock = value; }};
}

const response = (body, status = 200) => ({status, ok:status >= 200 && status < 300,
  json:async () => structuredClone(body)});

test("ordinary document reads only its same-origin source endpoint and keeps unsupported states empty", async () => {
  const unsupported = browser(response(null, 404));
  const missing = await createUiSource(unsupported.win).read();
  assert.equal(missing.status, "unavailable");
  assert.equal(unsupported.calls[0][0], "http://localhost:4173/project/ui-source.json");
  assert.deepEqual(unsupported.calls[0][1], {cache:"no-store", credentials:"same-origin", redirect:"error"});
  assert.deepEqual(missing.projects, []);
  assert.deepEqual(missing.tasks, []);
  assert.equal(missing.catalog.byId.size, 0);
  assert.equal(missing.frame.byTask.size, 0);
  assert.deepEqual(missing.capabilities, {decisions:false, ci:false, history:false, runs:false});
  assert.equal(missing.readHistory, undefined);
  const file = browser(response({version:1, source:"fixture"}), {protocol:"file:"});
  assert.equal((await createUiSource(file.win).read()).status, "unavailable");
  assert.equal(file.calls.length, 0);
});

test("local DTO projects stored rows without synthetic authority and preserves identity", async () => {
  const fake = browser(response(local));
  const source = createUiSource(fake.win);
  const first = await source.read();
  fake.setClock(9_000);
  const second = await source.read();
  assert.equal(first.status, "ready");
  assert.strictEqual(second.catalog, first.catalog);
  assert.strictEqual(second.projects, first.projects);
  assert.strictEqual(second.tasks, first.tasks);
  assert.strictEqual(second.frame, first.frame);
  assert.equal(first.frame.byTask.get("stored-task").activity.kind, "unknown");
  assert.equal(first.tasks[0].ledgerStatus, "未確認");
  assert.equal(first.tasks[0].code, "stored-task");
  assert.equal(first.tasks[0].edgesKnown, false);
  assert.equal(first.catalog.projectsById.get(projectId).name, "Stored project");
  assert.deepEqual(first.capabilities, {decisions:false, ci:false, history:false, runs:false});
  assert.equal(first.readHistory, undefined);
  assert.equal(first.reviewLink, undefined);
});

test("malformed, failed, and unknown sources fail closed without fixture fallback", async () => {
  for (const reply of [response({...local, version:2}), response({...local, catalog:{...local.catalog,
    tasks:[{...local.catalog.tasks[0], source:"fixture"}]}}), response({version:1, source:"unknown"}),
    response({version:1, source:"unavailable"}, 503)]) {
    const result = await createUiSource(browser(reply).win).read();
    assert.equal(result.status, "error");
    assert.equal(result.catalog.byId.size, 0);
    assert.equal(result.frame.byTask.size, 0);
    assert.equal(result.readHistory, undefined);
  }
  assert.equal((await createUiSource(browser(response({version:1, source:"unavailable"})).win).read()).status, "unavailable");
});

test("explicit fixture starts at zero on the injected clock and advances in five-second buckets", async () => {
  const fake = browser(response({version:1, source:"fixture"}));
  const source = createUiSource(fake.win);
  const first = await source.read();
  assert.equal(first.status, "ready");
  assert.equal(first.capabilities.history, true);
  assert.equal(typeof first.readHistory, "function");
  assert.equal(Object.hasOwn(first, "reviewLink"), false);
  assert.equal(first.frame.now, Date.parse("2026-12-05T09:00:00+09:00"));
  fake.setClock(5_999);
  const same = await source.read();
  assert.strictEqual(same.frame, first.frame);
  assert.strictEqual(same.catalog, first.catalog);
  fake.setClock(6_000);
  const later = await source.read();
  assert.equal(later.frame.now - first.frame.now, 5_000);
  assert.strictEqual(later.tasks, first.tasks);
});

test("watch serializes reads, ignores hidden stale results, and refreshes after visibility and bfcache", async () => {
  const handlers = new Map();
  const events = new Map();
  let tick;
  let active = 0;
  let calls = 0;
  const doc = {hidden:false, visibilityState:"visible",
    addEventListener:(name, fn) => handlers.set(name, fn),
    removeEventListener:(name) => handlers.delete(name)};
  const win = {setInterval:fn => { tick = fn; return 1; }, clearInterval:() => { tick = null; },
    addEventListener:(name, fn) => events.set(name, fn),
    removeEventListener:(name) => events.delete(name)};
  const resolve = [];
  const source = {read:() => { calls++; active++; assert.equal(active, 1); return new Promise(done => resolve.push(value => {
    active--; done(value);
  })); }};
  const seen = [];
  const dispose = watchUiSource(doc, win, source, value => seen.push(value));
  assert.equal(calls, 1);
  tick(); tick();
  assert.equal(calls, 1);
  doc.hidden = true;
  handlers.get("visibilitychange")();
  resolve.shift()(1);
  await Promise.resolve();
  assert.deepEqual(seen, []);
  doc.hidden = false;
  handlers.get("visibilitychange")();
  assert.equal(calls, 2);
  events.get("pagehide")();
  resolve.shift()(2);
  await Promise.resolve();
  assert.deepEqual(seen, []);
  events.get("pageshow")();
  assert.equal(calls, 3);
  resolve.shift()(3);
  await Promise.resolve();
  assert.deepEqual(seen, [3]);
  dispose();
  assert.equal(tick, null);
  assert.equal(handlers.size, 0);
  assert.equal(events.size, 0);
});
