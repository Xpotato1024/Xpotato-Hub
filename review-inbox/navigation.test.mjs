import test from 'node:test';
import assert from 'node:assert/strict';
import { mount } from './app.mjs';

// DOMイベントとHistoryの境界だけを駆動する。レイアウトやネイティブのフォーカス処理は測定しない。
function harness(historyState = {}, priorStates = []) {
  let focused;
  const stack = [...priorStates, historyState];
  let index = stack.length - 1;
  const makeTarget = () => {
    const events = {};
    return {
      addEventListener(type, listener) { events[type] = listener; },
      emit(type, payload) { events[type](payload); },
    };
  };
  const win = {
    ...makeTarget(), scrollY: 0, scrollTo(x, y) { this.scrollY = y; },
    history: {
      get state() { return stack[index]; },
      replaceState(value) { stack[index] = structuredClone(value); },
      pushState(value) { stack.splice(++index, Infinity, structuredClone(value)); },
      back() { assert.ok(index > 0); win.emit('popstate', { state: stack[--index] }); },
      forward() { assert.ok(index < stack.length - 1); win.emit('popstate', { state: stack[++index] }); },
    },
  };
  function element() {
    return {
      ...makeTarget(), innerHTML: '', open: false, scrollTop: 0, append() {},
      showModal() { this.open = true; }, close() { this.open = false; },
      querySelector(selector) {
        const token = selector.startsWith('[') ? selector.slice(1, -1)
          : selector.startsWith('#') ? 'id="' + selector.slice(1) + '"' : '<' + selector;
        if (!this.innerHTML.includes(token)) return null;
        return { focus() { focused = selector; } };
      },
    };
  }
  const main = element(), dialog = element(), project = element(), nav = element();
  const doc = { querySelector: id => ({ '#main': main, '#detail': dialog, '#project': project, '#nav': nav })[id], createElement: element };
  mount(win, doc);
  function click(root, key, value) {
    const attr = 'data-' + key + (value === undefined ? '' : '="' + value + '"');
    const tag = root.innerHTML.match(/<button\b[^>]*>/g)?.find(tag => tag.includes(attr));
    assert.ok(tag, attr);
    const dataset = Object.fromEntries([...tag.matchAll(/data-(\w+)="([^"]*)"/g)].map(m => [m[1], m[2]]));
    const button = { dataset, hasAttribute: name => tag.includes(' ' + name) };
    root.emit('click', { target: { closest: () => button } });
  }
  return { win, main, dialog, project, nav, click, focus: () => focused };
}

test('各入口で一覧の条件・位置・フォーカスに戻り、親の詳細からも元のリンクへ戻れる', () => {
  const { win, main, dialog, nav, click, focus } = harness();
  assert.equal(win.history.state.reviewInboxV1.filter, 'actionable');
  click(main, 'filter', 'held');
  for (const view of ['review', 'board', 'roadmap']) {
    click(nav, 'view', view);
    if (view === 'board') click(main, 'column', 'wait');
    const listing = main.innerHTML;
    win.scrollY = 360;
    click(main, 'pr', 126);
    assert.ok(dialog.open);
    assert.equal(focus(), '#detail-title');
    assert.match(dialog.innerHTML, /読書メモにしおりを追加/);
    dialog.scrollTop = 275;
    click(dialog, 'related', 'parent-122');
    assert.match(dialog.innerHTML, /段落と索引に共通IDを付ける/);
    click(dialog, 'back');
    assert.equal(dialog.scrollTop, 275);
    assert.equal(focus(), '[data-related="parent-122"]');
    win.history.back();
    assert.equal(dialog.open, false);
    assert.equal(main.innerHTML, listing);
    assert.equal(focus(), '[data-pr="126"]');
    assert.equal(win.scrollY, 360);
    assert.equal(win.history.state.reviewInboxV1.filter, 'held');
    if (view === 'board') assert.equal(win.history.state.reviewInboxV1.column, 'wait');
  }
});

test('the first actionable row opens its PR and returns through history to the same row', () => {
  const { win, main, dialog, click, focus } = harness();
  assert.equal(win.history.state.reviewInboxV1.filter, 'actionable');
  const firstRow = main.innerHTML.match(/<li class="editorial-row"[^>]*>[\s\S]*?<\/li>/)?.[0];
  assert.ok(firstRow);
  assert.match(firstRow, /data-review-task="first"/);
  assert.match(firstRow, /data-pr="122"/);
  click(main, 'pr', 122);
  assert.ok(dialog.open);
  assert.match(dialog.innerHTML, /PR #122/);
  win.history.back();
  assert.equal(dialog.open, false);
  assert.equal(focus(), '[data-pr="122"]');
  assert.equal(win.history.state.reviewInboxV1.filter, 'actionable');
});

test('legacy review filters migrate to all and new sessions default to actionable', () => {
  const listState = {
    reviewInboxV1: { project: 'komorebi', view: 'review', filter: 'open', column: 'review', trail: [], scroll: 42, focus: '126' },
  };
  const detailState = {
    reviewInboxV1: { ...listState.reviewInboxV1, trail: [126], scroll: 0, focus: null },
  };
  const { win, main, dialog, click, focus } = harness(detailState, [listState]);
  assert.equal(win.history.state.reviewInboxV1.filter, 'all');
  assert.match(main.innerHTML, /data-filter="all"[^>]*aria-pressed="true"/);
  assert.ok(dialog.open);
  assert.match(main.innerHTML, /data-pr="126"/);
  click(dialog, 'back');
  assert.equal(dialog.open, false);
  assert.match(main.innerHTML, /data-filter="all"[^>]*aria-pressed="true"/);
  assert.match(main.innerHTML, /data-pr="126"/);
  assert.equal(focus(), '[data-pr="126"]');
  assert.equal(win.scrollY, 42);
  click(main, 'filter', 'actionable');
  assert.equal(win.history.state.reviewInboxV1.filter, 'actionable');
  assert.equal(win.history.state.reviewInboxV1.project, 'komorebi');
});

test('循環PRの同じ番号を親と子から開いても、それぞれのリンクへ復帰する', () => {
  const { main, dialog, click, focus } = harness();
  click(main, 'filter', 'all');
  click(main, 'pr', 120);
  for (const key of ['child-121', 'parent-121']) {
    click(dialog, 'related', key);
    assert.match(dialog.innerHTML, /巻ごとの目次をまとめる/);
    click(dialog, 'back');
    assert.equal(focus(), '[data-related="' + key + '"]');
  }
});

test('プロジェクトの変更が全画面と共通詳細に反映され、進む・Escapeでも同じPRを往復できる', () => {
  const { win, main, dialog, project, nav, click, focus } = harness();
  project.value = 'nagi';
  project.emit('change', {});
  for (const view of ['review', 'board', 'roadmap']) {
    click(nav, 'view', view);
    assert.match(main.innerHTML, /観測一覧に風向きを追加/);
    assert.doesNotMatch(main.innerHTML, /本棚/);
  }
  click(main, 'pr', 128);
  assert.match(dialog.innerHTML, /観測一覧に風向きを追加/);
  let canceled = false;
  dialog.emit('cancel', { preventDefault() { canceled = true; } });
  assert.ok(canceled);
  assert.equal(dialog.open, false);
  assert.equal(focus(), '[data-pr="128"]');
  win.history.forward();
  assert.equal(dialog.open, true);
  assert.match(dialog.innerHTML, /観測一覧に風向きを追加/);
});
