import assert from "node:assert/strict";
import test from "node:test";
import {createHistorySession} from "./history.mjs";
import {FIRST_VISIT_MS, historyCursor, historyPage} from "../domain/history.mjs";

const scope = {projectId:"hub", taskId:null};
const now = 10 * FIRST_VISIT_MS;
const event = {projectId:"hub", seq:3, at:now, kind:"change", title:"作業を更新", taskIds:["HUB-024"]};

test("unavailable storage keeps an explicit acknowledgment valid for this tab", async () => {
  const requests = [];
  const session = createHistorySession(scope, {now:() => now, changed() {},
    storage:() => { throw new Error("storage unavailable"); },
    read:request => {
      requests.push(request);
      return historyPage(request, request.since ? [] : [event]);
    },
  });
  await session.toggle();
  assert.equal(requests[0].from, now - FIRST_VISIT_MS);
  assert.equal(requests[0].since, null);
  session.acknowledge();
  assert.match(session.state.notice, /このタブ/);
  await session.reload();
  assert.deepEqual(requests[1].since, historyCursor(scope, event));
  assert.equal(requests[1].from, 0);
  assert.deepEqual(session.state.page.events, []);
});

test("a cursor copied from another project is ignored; a newer saved acknowledgment is preserved", async () => {
  const key = seq => historyCursor(scope, {...event, seq});
  let saved = JSON.stringify({...key(1), projectId:"viewer"});
  const requests = [];
  const storage = {getItem:() => saved, setItem:(_id, value) => { saved = value; }};
  const session = createHistorySession(scope, {now:() => now, storage:() => storage, changed() {},
    read:request => { requests.push(request); return historyPage(request, [event]); },
  });
  await session.toggle();
  assert.equal(requests[0].since, null);
  saved = JSON.stringify(key(4)); // A second tab has confirmed a newer publication.
  session.acknowledge();
  assert.deepEqual(JSON.parse(saved), key(4));
});

test("a saved task refreshes an open newest page without moving an older page", async () => {
  const taskScope = {...scope, taskId:"HUB-024"};
  const events = Array.from({length:21}, (_,i) => ({...event, seq:21-i}));
  const requests = [];
  const session = createHistorySession(taskScope, {
    now:() => now, changed() {},
    read:request => {
      requests.push(request);
      const eligible = request.before ? events.filter(item => item.seq < request.before.seq) : events;
      return historyPage(request, eligible.slice(0, 21));
    },
  });
  await session.refreshAfterTaskWrite();
  assert.equal(requests.length, 0);
  await session.toggle();
  assert.equal(session.state.page.events[0].seq, 21);
  events.unshift({...event, seq:22});
  await session.refreshAfterTaskWrite();
  assert.equal(session.state.page.events[0].seq, 22);
  await session.more();
  const olderPage = session.state.page;
  await session.refreshAfterTaskWrite();
  assert.equal(requests.length, 3);
  assert.equal(session.state.page, olderPage);
});

test("a save during the newest task history load requests one fresh read", async () => {
  const taskScope = {...scope, taskId:"HUB-024"};
  let calls = 0;
  let release;
  const wait = new Promise(resolve => { release = resolve; });
  const session = createHistorySession(taskScope, {
    now:() => now, changed() {},
    async read(request) {
      calls++;
      if (calls === 1) { await wait; return historyPage(request, []); }
      return historyPage(request, [event]);
    },
  });
  const loaded = session.toggle();
  session.refreshAfterTaskWrite();
  session.refreshAfterTaskWrite();
  release();
  await loaded;
  assert.equal(calls, 2);
  assert.equal(session.state.page.events[0].seq, 3);
});

test("project retry keeps the last good page and only consumes the checked events", async () => {
  const rows = Array.from({length:4096}, (_, i) => ({...event, seq:4096-i}));
  const first = historyPage(scope, rows.slice(0, 21));
  let page = first;
  const requests = [];
  const session = createHistorySession(scope, {now:() => now, changed() {},
    read(request) { requests.push(request); return page; },
  });
  await session.toggle();
  const previous = session.state.page;
  assert.equal(previous.events.length, 20);
  page = {events:rows, hasMore:false, next:null};
  await session.more();
  assert.equal(session.state.error, true);
  assert.equal(session.state.page, previous);
  assert.equal(session.canAcknowledge(), false);

  let reads = 0;
  const older = rows.slice(20);
  page = {get events() { return ++reads <= 2 ? older.slice(0, 1) : older; }, hasMore:false, next:null};
  await session.reload();
  assert.deepEqual(requests[2], requests[1]);
  assert.deepEqual(session.state.page.events.map(row => row.seq), [older[0].seq]);
  assert.equal(reads, 1);
});
