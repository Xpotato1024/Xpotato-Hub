import test from "node:test";
import assert from "node:assert/strict";
import { bindBranchPinch } from "./ui/branch-pinch.mjs";

class PlotTarget extends EventTarget {
  constructor() {
    super();
    this.descendants = new Set();
  }

  child() {
    const target = new EventTarget();
    this.descendants.add(target);
    return target;
  }

  contains(target) {
    return target === this || this.descendants.has(target);
  }
}

function touch(identifier, target, clientX, clientY) {
  return {
    identifier,
    target,
    clientX,
    clientY,
    pageX: clientX,
    pageY: clientY,
    screenX: clientX,
    screenY: clientY,
    radiusX: 1,
    radiusY: 1,
    rotationAngle: 0,
    force: 0.5,
  };
}

function touchList(touches) {
  const list = [...touches];
  Object.defineProperty(list, "item", {
    value(index) { return list[index] ?? null; },
  });
  return Object.freeze(list);
}

function touchEvent(type, touches, changedTouches, { cancelable = true } = {}) {
  const event = new Event(type, { bubbles: true, cancelable, composed: true });
  Object.defineProperties(event, {
    touches: { value: touchList(touches), enumerable: true },
    changedTouches: { value: touchList(changedTouches), enumerable: true },
  });
  return event;
}

function dispatchTouch(plot, type, touches, changedTouches, options) {
  const event = touchEvent(type, touches, changedTouches, options);
  plot.dispatchEvent(event);
  return event;
}

function mouseClick(detail, clientX = 0, clientY = 0) {
  const options = { bubbles: true, cancelable: true, detail, clientX, clientY, button: 0, buttons: 0 };
  const event = typeof MouseEvent === "function"
    ? new MouseEvent("click", options)
    : new Event("click", { bubbles: true, cancelable: true });
  for (const [key, value] of Object.entries(options)) {
    if (!(key in event)) Object.defineProperty(event, key, { value, enumerable: true });
  }
  return event;
}

function callbacks() {
  const calls = { starts: [], moves: [], ends: 0 };
  return {
    calls,
    handlers: {
      start: point => calls.starts.push(point),
      move: (ratio, point) => calls.moves.push({ ratio, point }),
      end: () => { calls.ends += 1; },
    },
  };
}

test("single touch stays native; a second in-plot touch starts and scales once by ID and midpoint", () => {
  const plot = new PlotTarget();
  const card = plot.child();
  const outside = new EventTarget();
  const { calls, handlers } = callbacks();
  const dispose = bindBranchPinch(plot, handlers);

  try {
    const first = touch(11, card, 20, 30);
    const singleStart = dispatchTouch(plot, "touchstart", [first], [first]);
    assert.equal(singleStart.defaultPrevented, false);
    assert.deepEqual(calls.starts, []);

    const outsideFinger = touch(22, outside, 100, 30);
    const outsideStart = dispatchTouch(plot, "touchstart", [first, outsideFinger], [outsideFinger]);
    assert.equal(outsideStart.defaultPrevented, false);
    assert.deepEqual(calls.starts, []);

    dispatchTouch(plot, "touchend", [first], [outsideFinger]);
    const second = touch(33, plot, 40, 30);
    const claimedStart = dispatchTouch(plot, "touchstart", [first, second], [second]);
    assert.equal(claimedStart.defaultPrevented, true);
    assert.deepEqual(calls.starts, [{ x: 30, y: 30 }]);

    const movedFirst = touch(11, card, 25, 55);
    const movedSecond = touch(33, plot, 65, 55);
    const moved = dispatchTouch(plot, "touchmove", [movedSecond, movedFirst], [movedSecond, movedFirst]);
    assert.equal(moved.defaultPrevented, true);
    assert.deepEqual(calls.moves, [{ ratio: 2, point: { x: 45, y: 55 } }]);
  } finally {
    dispose();
  }
});

test("lifting one finger restores native single-touch movement and Safari guards stay scoped", () => {
  const plot = new PlotTarget();
  const card = plot.child();
  const { calls, handlers } = callbacks();
  const dispose = bindBranchPinch(plot, handlers);
  const guardObservations = [];
  plot.addEventListener("gesturestart", event => guardObservations.push(event.defaultPrevented), true);

  try {
    const first = touch(1, card, 10, 10);
    const second = touch(2, plot, 30, 10);
    dispatchTouch(plot, "touchstart", [first], [first]);
    assert.equal(dispatchTouch(plot, "touchstart", [first, second], [second]).defaultPrevented, true);

    for (const type of ["gesturestart", "gesturechange", "gestureend"]) {
      const event = new Event(type, { bubbles: true, cancelable: true });
      plot.dispatchEvent(event);
      assert.equal(event.defaultPrevented, true);
    }
    assert.deepEqual(guardObservations, [true]);
    assert.deepEqual(calls.moves, []);

    const lifted = dispatchTouch(plot, "touchend", [first], [second]);
    assert.equal(lifted.defaultPrevented, false);
    assert.equal(calls.ends, 1);
    const movedFirst = touch(1, card, 12, 14);
    const singleMove = dispatchTouch(plot, "touchmove", [movedFirst], [movedFirst]);
    assert.equal(singleMove.defaultPrevented, false);
    assert.deepEqual(calls.moves, []);

    const elsewhere = new EventTarget();
    const unscopedGesture = new Event("gesturestart", { cancelable: true });
    elsewhere.dispatchEvent(unscopedGesture);
    assert.equal(unscopedGesture.defaultPrevented, false);
  } finally {
    dispose();
  }
});

test("touch cancellation ends the pair and a fresh pair starts with a new ratio baseline", () => {
  const plot = new PlotTarget();
  const card = plot.child();
  const { calls, handlers } = callbacks();
  const dispose = bindBranchPinch(plot, handlers);

  try {
    const first = touch(1, card, 10, 20);
    const second = touch(2, plot, 30, 20);
    dispatchTouch(plot, "touchstart", [first], [first]);
    dispatchTouch(plot, "touchstart", [first, second], [second]);
    assert.deepEqual(calls.starts, [{ x: 20, y: 20 }]);

    dispatchTouch(plot, "touchcancel", [], [first, second]);
    assert.equal(calls.ends, 1);

    const restartedFirst = touch(3, card, 40, 50);
    const restartedSecond = touch(4, plot, 60, 50);
    dispatchTouch(plot, "touchstart", [restartedFirst], [restartedFirst]);
    dispatchTouch(plot, "touchstart", [restartedFirst, restartedSecond], [restartedSecond]);
    assert.deepEqual(calls.starts, [{ x: 20, y: 20 }, { x: 50, y: 50 }]);

    const movedFirst = touch(3, card, 35, 50);
    const movedSecond = touch(4, plot, 65, 50);
    dispatchTouch(plot, "touchmove", [movedFirst, movedSecond], [movedFirst, movedSecond]);
    assert.deepEqual(calls.moves, [{ ratio: 1.5, point: { x: 50, y: 50 } }]);
  } finally {
    dispose();
    dispose();
  }
  assert.equal(calls.ends, 2);
});

test("pinch blocks compatibility clicks but leaves keyboard and the next real tap usable", () => {
  const plot = new PlotTarget();
  const card = plot.child();
  const { handlers } = callbacks();
  const dispose = bindBranchPinch(plot, handlers);

  try {
    const first = touch(1, card, 20, 30);
    const second = touch(2, plot, 40, 30);
    dispatchTouch(plot, "touchstart", [first], [first]);
    dispatchTouch(plot, "touchstart", [first, second], [second]);
    const clickDuringPinch = mouseClick(1, 30, 30);
    plot.dispatchEvent(clickDuringPinch);
    assert.equal(clickDuringPinch.defaultPrevented, true);

    dispatchTouch(plot, "touchend", [], [first, second]);
    const keyboardClick = mouseClick(0, 30, 30);
    plot.dispatchEvent(keyboardClick);
    assert.equal(keyboardClick.defaultPrevented, false);

    const compatibilityClick = mouseClick(1, 30, 30);
    plot.dispatchEvent(compatibilityClick);
    assert.equal(compatibilityClick.defaultPrevented, true);

    const tap = touch(3, card, 80, 90);
    dispatchTouch(plot, "touchstart", [tap], [tap]);
    dispatchTouch(plot, "touchend", [], [tap]);
    const nextTapClick = mouseClick(1, 80, 90);
    plot.dispatchEvent(nextTapClick);
    assert.equal(nextTapClick.defaultPrevented, false);
  } finally {
    dispose();
  }
});
