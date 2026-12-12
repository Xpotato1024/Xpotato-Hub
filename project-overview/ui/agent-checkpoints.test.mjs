import assert from "node:assert/strict";
import test from "node:test";
import { agentCheckpointsHTML } from "./agent-checkpoints.mjs";

const fresh = {status: "active", freshness: "fresh"};
const done = {label: "変更点を整理", state: "done"};
const current = {label: "差分を作成", state: "current"};
const pending = {label: "回帰確認", state: "pending"};
const intervals = html => Array.from(html.matchAll(/data-interval="([^"]+)"/g), match => match[1]);

test("a reached checkpoint fills only the connection between two reached points", () => {
  assert.deepEqual(intervals(agentCheckpointsHTML([done], fresh)), []);
  assert.deepEqual(intervals(agentCheckpointsHTML([done, current, pending], fresh)), ["upcoming", "upcoming"]);
  assert.deepEqual(intervals(agentCheckpointsHTML([done, {...current, state: "done"}, pending], fresh)),
    ["reached", "upcoming"]);
  assert.deepEqual(intervals(agentCheckpointsHTML([done, {...pending, state: "done"}], fresh)), ["reached"]);
  assert.deepEqual(intervals(agentCheckpointsHTML([pending, done], fresh)), ["upcoming"]);
  assert.deepEqual(intervals(agentCheckpointsHTML([{...current, started: true}, pending], fresh)), ["upcoming"]);
});

test("only a fresh active run with interval evidence shows work underway", () => {
  const started = [done, {...current, started: true}, pending];
  const html = agentCheckpointsHTML(started, fresh);
  assert.deepEqual(intervals(html), ["underway", "upcoming"]);
  assert.match(html, /class="sr-only"> 現在、進行中<\/span>/);
  assert.doesNotMatch(html, /%|role="progressbar"|aria-value/);
  for (const run of [undefined, {...fresh, status: "waiting-approval"}, {...fresh, status: "completed"},
    {...fresh, freshness: "disconnected"}, {...fresh, freshness: "expired"}, {...fresh, freshness: "awaiting-heartbeat"}]) {
    assert.deepEqual(intervals(agentCheckpointsHTML(started, run)), ["upcoming", "upcoming"]);
  }
});

test("explicit interval measurements control the fill and the accessible text", () => {
  const html = agentCheckpointsHTML([done, {...current, progressPercent: 28.5}, pending], fresh);
  assert.deepEqual(intervals(html), ["measured", "upcoming"]);
  assert.match(html, /aria-hidden="true" data-interval="measured" style="--checkpoint-fill:28\.5%"/);
  assert.match(html, /class="sr-only"> 現在、進行中（区間の計測値 28\.5%）<\/span>/);
  assert.match(agentCheckpointsHTML([done, {...current, progressPercent: 0}], fresh), /--checkpoint-fill:0%/);
  for (const progressPercent of ["20", NaN, Infinity, -1, 100]) {
    assert.deepEqual(intervals(agentCheckpointsHTML([done, {...current, progressPercent}], fresh)), ["upcoming"]);
    assert.deepEqual(intervals(agentCheckpointsHTML([done, {...current, progressPercent, started: true}], fresh)), ["underway"]);
  }
});

test("stage labels are escaped and state text is available to assistive technology", () => {
  const html = agentCheckpointsHTML([done, current, {...pending, label: "<script>"}], fresh);
  assert.match(html, /<ol class="agent-checkpoints" role="list" aria-label="チェックポイント">/);
  assert.match(html, /data-step-state="current" aria-current="step"/);
  for (const [label, status] of [[done.label, "完了"], [current.label, "現在"], ["&lt;script&gt;", "未完了"]]) {
    assert.ok(html.includes(`<span class="agent-checkpoint-label">${label}</span><span class="sr-only"> ${status}</span>`));
  }
  assert.doesNotMatch(html, /tabindex|aria-selected|<script>/);
});

test("missing or unusable checkpoint plans are visibly unrecorded", () => {
  for (const plan of [undefined, [], [{label: "要確認"}], [current, current], [null], Array(1)]) {
    assert.equal(agentCheckpointsHTML(plan, fresh), '<div class="agent-progress"><p>進捗未記録</p></div>');
  }
});

test("compact checkpoints reuse interval semantics but expose no duplicate labels", () => {
  const points = [done, {...current, progressPercent:28.5}, pending];
  const html = agentCheckpointsHTML(points, fresh, {compact:true});
  assert.deepEqual(intervals(html), intervals(agentCheckpointsHTML(points, fresh)));
  assert.match(html, /aria-hidden="true"/);
  assert.match(html, /--checkpoint-fill:28\.5%/);
  assert.doesNotMatch(html, /<(?:div|ol|li)\b|aria-current|sr-only|変更点を整理|差分を作成/);
  assert.equal(agentCheckpointsHTML([], fresh, {compact:true}), "");
});
