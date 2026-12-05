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
