import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { setImmediate } from 'node:timers/promises';
import { runInNewContext } from 'node:vm';
import test from 'node:test';

class Element {
  constructor(tag) {
    this.tag = tag;
    this.attributes = new Map();
    this.events = new Map();
    this.children = [];
    this.value = '';
    this.disabled = false;
  }

  set textContent(value) { this.children = [value]; }
  get textContent() {
    return this.children.map(child => typeof child === 'string' ? child : child.textContent).join('');
  }

  append(...children) { this.children.push(...children); }
  replaceChildren(...children) { this.children = children; }
  addEventListener(type, handler) { this.events.set(type, handler); }
  setAttribute(name, value) { this.attributes.set(name, value); }

  descendants() {
    return this.children.filter(child => child instanceof Element)
      .flatMap(child => [child, ...child.descendants()]);
  }
  querySelectorAll(name) { return this.descendants().filter(child => child.tag === name); }
}

test('schedule inspector only fetches on opening or refresh; icons distinguish due, claim and start authorization', async () => {
  const ids = ['schedule-status', 'schedule-controls', 'schedule-list', 'schedule-reload', 'schedule-create', 'schedule-target-note'];
  const nodes = Object.fromEntries(ids.map(id => ['#' + id, new Element('div')]));
  const formParts = Object.fromEntries(['fieldset', 'button[type="submit"]', 'plan', 'runner'].map(name => [name, new Element(name)]));
  const form = nodes['#schedule-create'];
  form.querySelector = name => formParts[name];
  form.elements = { namedItem: name => formParts[name] };
  const document = { querySelector: id => nodes[id], createElement: tag => new Element(tag),
    createElementNS: (_namespace, tag) => new Element(tag) };
  const requests = [];
  const dueMs = Date.parse('2026-12-06T00:00:00Z');
  const base = { runner: 'fixture', intervalMs: 60_000, enabled: true, nextDueMs: dueMs,
    lastResult: null, nextOccurrenceState: 'scheduled' };
  const occurrence = { dueMs, workId: 'synthetic' };
  const payload = { status: 'ready', runners: ['fixture'], schedules: [
    { ...base, scheduleId: 'next', nextOccurrenceState: 'due', latestOccurrence: null },
    { ...base, scheduleId: 'pending', latestOccurrence: { ...occurrence, status: 'assigned', dispatchState: 'pending-dispatch' } },
    { ...base, scheduleId: 'claimed', latestOccurrence: { ...occurrence, status: 'assigned', dispatchState: 'dispatched' } },
    { ...base, scheduleId: 'allowed', latestOccurrence: { ...occurrence, status: 'start-authorized', dispatchState: 'dispatched' } },
    { ...base, scheduleId: 'legacy', latestOccurrence: { ...occurrence, status: 'assigned' } },
  ] };
  runInNewContext(readFileSync(new URL('../public/schedules.mjs', import.meta.url), 'utf8'), {
    document, URLSearchParams, Option: class {}, fetch: async (url, { method }) => {
      requests.push([url, method]);
      const history = { occurrences: [
        { dueMs, status: 'skipped-late', missed: { earlierSkipped: 2, skippedLate: true } },
        { dueMs: dueMs - 60_000, status: 'assigned' },
      ] };
      return { ok: true, json: async () => url.includes('?') ? history : payload };
    },
  });
  await setImmediate();
  const list = nodes['#schedule-list'];
  assert.deepEqual(requests, [['/api/local/schedules', 'GET']]);
  const cards = list.querySelectorAll('li');
  const expected = [['due', '予定時刻に到達'], ['pending', 'Runner の取得待ち'],
    ['claimed', 'Runner 取得済み'], ['started', '開始許可済み'], []];
  for (const [index, card] of cards.entries()) {
    const marks = card.descendants().filter(child => child.attributes.has('data-schedule-milestone'));
    const [kind, name] = expected[index];
    assert.deepEqual(marks.map(mark => mark.attributes.get('data-schedule-milestone')), kind ? [kind] : []);
    if (kind) {
      assert.equal(marks[0].textContent.trim(), name);
      assert.equal(marks[0].querySelectorAll('svg')[0].attributes.get('aria-hidden'), 'true');
    }
  }
  assert.equal(cards.length, expected.length);
  assert.doesNotMatch(cards[2].textContent, /開始許可/);
  assert.doesNotMatch(cards[4].textContent, /Runner 取得済み/);
  nodes['#schedule-reload'].events.get('click')();
  await setImmediate();
  assert.deepEqual(requests, [['/api/local/schedules', 'GET'], ['/api/local/schedules', 'GET']]);
  const details = list.querySelectorAll('details')[0];
  await details.events.get('toggle')();
  assert.equal(requests.length, 2);
  details.open = true;
  await details.events.get('toggle')();
  assert.deepEqual(requests[2], ['/api/local/schedules?scheduleId=next', 'GET']);
  const historyMarks = details.descendants().filter(child => child.attributes.has('data-schedule-milestone'));
  assert.equal(historyMarks.length, 1);
  assert.equal(historyMarks[0].attributes.get('data-schedule-milestone'), 'missed');
  assert.equal(historyMarks[0].attributes.get('aria-label'), '以前の 2 回を見送り、この回は猶予切れで見送り');
  assert.equal(historyMarks[0].textContent, '');
});
