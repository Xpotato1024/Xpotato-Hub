import assert from "node:assert/strict";
import test from "node:test";
import {createUiSource, watchUiSource} from "./ui-source.mjs";

const projectId = "hub-project-" + "a".repeat(64);
const local = {version:1, source:"local", catalog:{
  projects:[{id:projectId, name:"Stored project", origin:{kind:"hub"}}],
  tasks:[{id:"stored-task", title:"Stored task", projectId, hubTaskId:"stored-task", ledgerStatus:"未確認"}],
}};

function browser(reply, {protocol = "http:", timers = {setTimeout, clearTimeout}} = {}) {
  const calls = [];
  let clock = 1_000;
  const win = {
    location:{protocol, origin:"http://localhost:4173", href:`${protocol === "file:" ? "file:///tmp" : "http://localhost:4173/project"}/work.html?view=search`},
    Date:{now:() => clock}, performance:{now:() => clock},
    ...timers,
    async fetch(...args) { calls.push(args); return typeof reply === "function" ? reply(...args) : reply; },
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
  const {signal, ...options} = unsupported.calls[0][1];
  assert.ok(signal instanceof AbortSignal);
  assert.deepEqual(options, {cache:"no-store", credentials:"same-origin", redirect:"error"});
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
  assert.equal(first.source, "local");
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

test("task history is available only when the local server advertises it, and is read on demand", async () => {
  const page = {events:[], hasMore:false, next:null};
  const mock = browser((url) => new URL(url).pathname === "/api/tasks" ? response(page) : {
    ...response(local), headers:new Headers({"X-Hub-Local-Task-History":"available"}),
  });
  const source = await createUiSource(mock.win).read();
  assert.equal(source.capabilities.taskHistory, true);
  assert.equal(mock.calls.length, 1);
  assert.deepEqual(await source.readHistory({projectId, taskId:"stored-task", before:null}), page);
  assert.equal(mock.calls[1][0].toString(), "http://localhost:4173/api/tasks?id=stored-task&historyProject=" + projectId);
});

test("malformed, failed, and unknown sources fail closed without fixture fallback", async () => {
  for (const reply of [response({...local, version:2}), response({...local, catalog:{...local.catalog,
    tasks:[{...local.catalog.tasks[0], source:"fixture"}]}}), response({version:1, source:"unknown"}),
    {...response(null), json:async () => { throw new SyntaxError("Invalid JSON"); }}]) {
    const result = await createUiSource(browser(reply).win).read();
    assert.equal(result.status, "error");
    assert.equal(result.catalog.byId.size, 0);
    assert.equal(result.frame.byTask.size, 0);
    assert.equal(result.readHistory, undefined);
  }
  assert.equal((await createUiSource(browser(response({version:1, source:"unavailable"})).win).read()).status, "unavailable");
});

test("source separates transient failures from explicit authorization and availability responses", async () => {
  const replies = [response(local), () => { throw new TypeError("Connection closed"); },
    () => ({...response(null), json:async () => { throw new TypeError("Body interrupted"); }}),
    response({message:"gateway error"}, 502), response(null, 401), response(null, 403),
    response({version:1, source:"unavailable"}, 503), response({version:2, source:"unavailable"}, 503),
    response({version:1, source:"unknown"}), response(local)];
  const source = createUiSource(browser(() => {
    const reply = replies.shift();
    return typeof reply === "function" ? reply() : reply;
  }).win);
  const ready = await source.read();
  for (const status of ["transient", "transient", "transient", "unauthorized", "unauthorized", "unavailable", "error", "error"]) {
    const result = await source.read();
    assert.equal(result.status, status);
    assert.equal(result.catalog.byId.size, 0);
  }
  assert.strictEqual(await source.read(), ready);
});

for (const phase of ["headers", "body"]) {
  test(`one deadline aborts a stalled ${phase} read and discards a late result`, async () => {
    let expired;
    let clearCount = 0;
    const timers = {
      setTimeout(fn, delay) { assert.equal(delay, 4000); expired = fn; return 1; },
      clearTimeout(id) { assert.equal(id, 1); clearCount++; },
    };
    let release;
    const held = new Promise(resolve => { release = resolve; });
    let enterBody;
    const bodyStarted = new Promise(resolve => { enterBody = resolve; });
    const replies = [phase === "headers" ? held : {...response(null), json() { enterBody(); return held; }},
      response(local), response(local)];
    const {win, calls} = browser(() => replies.shift(), {timers});
    const source = createUiSource(win);
    const stalled = source.read();
    if (phase === "body") await bodyStarted;
    const signal = calls[0][1].signal;
    assert.equal(signal.aborted, false);
    expired();
    assert.equal(signal.aborted, true);
    assert.equal((await stalled).status, "transient");
    const ready = await source.read();
    const late = {...local, catalog:{...local.catalog, tasks:[]}};
    release(phase === "headers" ? response(late) : late);
    await new Promise(resolve => setImmediate(resolve));
    assert.strictEqual(await source.read(), ready);
    assert.equal(clearCount, 3);
  });
}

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

test("local task history rejects oversized responses before returning a page", async () => {
  const page = {events:[], hasMore:false, next:null};
  const mock = browser(url => new URL(url).pathname === "/api/tasks" ? response(page) : {
    ...response(local), headers:new Headers({"X-Hub-Local-Task-History":"available"}),
  });
  const source = await createUiSource(mock.win).read();
  for (const length of [21, 4096]) {
    page.events = Array(length).fill(null);
    await assert.rejects(source.readHistory({projectId, taskId:"stored-task"}), /Invalid history page/);
  }
});
