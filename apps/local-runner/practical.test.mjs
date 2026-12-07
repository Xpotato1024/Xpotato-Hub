import assert from 'node:assert/strict';
import test from 'node:test';
import { openHub } from './storage.mjs';
import { openOutbox } from './sqlite.mjs';
import { runOnce } from './runner.mjs';
import { watchRunner } from './watch.mjs';
import {
  REVIEW_PROFILE, REVIEW_SCOPE, MAX_TEXT_BYTES, readReviewFile, reviewSnapshot, parseReviewResult,
} from './document-review.mjs';
import { fileURLToPath } from 'node:url';

const document = '# 紙の模型\n\n棚に置く。\n作業前に必要な物をそろえる。';
const finding = { line: 4, code: 'missing-prerequisite' };
const completed = { status: 'completed', findings: [finding] };
const fixture = fileURLToPath(new URL('review-fixture.md', import.meta.url));

function setup(t) {
  const hub = openHub(':memory:');
  const outbox = openOutbox(':memory:');
  t.after(() => { outbox.close(); hub.close(); });
  const enroll = (name) => {
    const now = Date.now();
    const identity = { fingerprint: name, validFrom: now - 1000, validTo: now + 60000 };
    hub.join(identity, hub.invite(name).token);
    hub.approve(name, name);
    return identity;
  };
  const a = enroll('llm-01');
  const b = enroll('ws-01');
  const send = (identity) => async (action, body) => {
    if (action === 'claim') return hub.claim(identity, body?.reviewProfile);
    const args = [body.workId, body.attemptId];
    return action === 'start' ? hub.start(identity, ...args) : hub.result(identity, ...args, body.result);
  };
  return { hub, outbox, a, b, request: send(a) };
}

test('explicit Runner approval and profile opt-in isolate a document snapshot', async (t) => {
  const { hub, outbox, a, b, request } = setup(t);
  const snapshot = reviewSnapshot(document);
  assert.throws(() => hub.dispatchReview('llm-01', 'review-a', snapshot), { status: 403 });
  assert.throws(() => hub.approveReview('llm-01', b.fingerprint), { status: 409 });
  hub.approveReview('llm-01', a.fingerprint);
  hub.dispatchReview('llm-01', 'review-a', snapshot);
  hub.dispatchReview('llm-01', 'review-a', snapshot);
  assert.throws(() => hub.dispatchReview('llm-01', 'review-a', reviewSnapshot('別の文章')), { status: 409 });
  assert.equal(hub.claim(a), null);
  assert.equal(hub.claim(b, REVIEW_PROFILE), null);
  const task = hub.claim(a, REVIEW_PROFILE);
  assert.deepEqual(task.snapshot, snapshot);
  assert.throws(() => hub.start(b, task.workId, task.attemptId), { status: 404 });
  assert.throws(() => hub.result(b, task.workId, task.attemptId, completed), { status: 404 });
  for (const changes of [
    { scope: { ...REVIEW_SCOPE, projectId: 'other' } },
    { profile: 'unknown-profile' },
    { snapshot: { ...snapshot, text: '改変' } },
  ]) {
    await assert.rejects(runOnce(async () => ({ ...task, ...changes }), outbox, () => assert.fail(), {
      reviewEnabled: true,
    }), { status: 400 });
  }
  await assert.rejects(runOnce(async () => task, outbox, () => assert.fail()), { status: 400 });
  assert.equal(hub.claim(a, REVIEW_PROFILE).startedAt, null);
  await runOnce(request, outbox, async () => completed, { reviewEnabled: true });
  assert.equal(JSON.stringify(hub.inspect()).includes(document), false);
  assert.deepEqual(hub.inspect().tasks[0].result, completed);
});

test('document snapshots are bound to UTF-8 bytes and findings differ from free text', () => {
  const snapshot = reviewSnapshot(document);
  assert.equal(snapshot.bytes, Buffer.byteLength(document));
  assert.equal(readReviewFile(fixture).version, 1);
  for (const text of ['', ' \n', 'a\0b', '\ud800', '紙'.repeat(MAX_TEXT_BYTES)]) {
    assert.throws(() => reviewSnapshot(text), { status: 400 });
  }
  const valid = JSON.stringify({ findings: [finding] });
  assert.deepEqual(parseReviewResult(valid, snapshot), completed);
  for (const invalid of [
    'invalid', 'null', '{"findings":[],"summary":"fixture secret"}',
    '{"findings":[{"line":5,"code":"missing-prerequisite"}]}',
    '{"findings":[{"line":4,"code":"other"}]}',
    '{"findings":[{"line":4,"code":"missing-prerequisite","quote":"fixture secret"}]}',
    JSON.stringify({ findings: Array(6).fill(finding) }),
    JSON.stringify({ findings: [finding, finding] }),
  ]) {
    assert.deepEqual(parseReviewResult(invalid, snapshot), { status: 'invalid-output' });
  }
});

test('watch backs off within bounds and Ctrl+C stops the next poll', async () => {
  const controller = new AbortController();
  const waits = [];
  let polls = 0;
  const result = await watchRunner(async () => {
    polls++;
    if (polls <= 7) return { state: 'idle' };
    if (polls <= 14) throw new Error('synthetic network error');
    return { state: 'returned', workId: 'a' };
  }, {
    signal: controller.signal,
    sleep: async (ms) => {
      waits.push(ms);
      if (waits.length === 15) controller.abort();
    },
  });
  assert.equal(polls, 15);
  assert.deepEqual(waits, [1000, 2000, 4000, 8000, 10000, 10000, 10000,
    2000, 4000, 8000, 16000, 30000, 30000, 30000, 1000]);
  assert.deepEqual(result, { state: 'stopped' });
});

test('watch stops after an ambiguous start even if Hub never received it', async (t) => {
  const { hub, outbox, a, request } = setup(t);
  hub.approveReview('llm-01', a.fingerprint);
  hub.dispatchReview('llm-01', 'review-a', reviewSnapshot(document));
  const launch = () => assert.fail('ambiguous start must not launch');
  const options = { reviewEnabled: true };
  const dropStart = async (action, body) => {
    if (action === 'start') throw new Error('lost request');
    return request(action, body);
  };
  assert.deepEqual(await watchRunner(() => runOnce(dropStart, outbox, launch, options), {
    sleep: () => assert.fail('must stop polling after an ambiguous start'),
  }), { state: 'start-uncertain', workId: 'review-a' });
  assert.equal(hub.claim(a, REVIEW_PROFILE).startedAt, null);
  assert.deepEqual(await runOnce(request, outbox, launch, options), { state: 'start-uncertain', workId: 'review-a' });
});

test('watch replays a saved result without relaunching the worker', async (t) => {
  const { hub, outbox, a, request } = setup(t);
  hub.approveReview('llm-01', a.fingerprint);
  hub.dispatchReview('llm-01', 'review-a', reviewSnapshot(document));
  const controller = new AbortController();
  let posts = 0;
  let launches = 0;
  const lossy = async (action, body) => {
    const reply = await request(action, body);
    if (action === 'result' && ++posts === 1) return { completedAt: reply.completedAt };
    return reply;
  };
  let waits = 0;
  await watchRunner(() => runOnce(lossy, outbox, async () => {
    launches++;
    return completed;
  }, { reviewEnabled: true }), {
    signal: controller.signal,
    sleep: async () => { if (++waits === 2) controller.abort(); },
  });
  assert.equal(posts, 2);
  assert.equal(launches, 1);
  assert.deepEqual(hub.inspect().tasks[0].result, completed);
  assert.deepEqual(outbox.pending(), []);
});

test('Ctrl+C during claim prevents start, and concurrent polling gives one launch permit', async (t) => {
  const { hub, outbox, a, request } = setup(t);
  hub.approveReview('llm-01', a.fingerprint);
  hub.dispatchReview('llm-01', 'review-a', reviewSnapshot(document));
  const controller = new AbortController();
  const options = { reviewEnabled: true, signal: controller.signal };
  const stopped = await runOnce(async (action, body) => {
    assert.equal(action, 'claim');
    const reply = await request(action, body);
    controller.abort();
    return reply;
  }, outbox, () => assert.fail('stopped Runner launched a child'), options);
  assert.deepEqual(stopped, { state: 'stopped' });
  assert.equal(hub.claim(a, REVIEW_PROFILE).startedAt, null);
  let launches = 0;
  const step = () => runOnce(request, outbox, async () => {
    launches++;
    return completed;
  }, { reviewEnabled: true });
  const outcomes = await Promise.all([step(), step()]);
  assert.equal(launches, 1);
  assert.deepEqual(outcomes.map(({ state }) => state).sort(), ['returned', 'start-uncertain']);
});
