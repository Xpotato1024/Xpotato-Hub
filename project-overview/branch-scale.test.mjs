import test from "node:test";
import assert from "node:assert/strict";
import { boundedScale, fitScale, graphPoint, scrollCorrection } from "./ui/branch-scale.mjs";

test("fitScale leaves small content alone and shrinks wide or tall content to fit", () => {
  assert.equal(fitScale(120, 80, 400, 300), 1);
  assert.equal(fitScale(1600, 800, 800, 600), 0.5);
  assert.equal(fitScale(600, 1600, 1200, 400), 0.25);
  assert.equal(fitScale(1600, 1200, 800, 600), 0.5);
});

test("fitScale falls back to one for zero, negative, or non-finite metrics", () => {
  for (const invalid of [0, -1, NaN, Infinity, -Infinity]) {
    assert.equal(fitScale(invalid, 100, 200, 200), 1);
    assert.equal(fitScale(100, invalid, 200, 200), 1);
    assert.equal(fitScale(100, 100, invalid, 200), 1);
    assert.equal(fitScale(100, 100, 200, invalid), 1);
  }
});

test("boundedScale applies the fit-aware minimum and maximum and stays finite", () => {
  assert.equal(boundedScale(0.1, 1), 0.25);
  assert.equal(boundedScale(0.05, 0.1), 0.1);
  assert.equal(boundedScale(1.25, 0.1), 1.25);
  assert.equal(boundedScale(3, 0.5), 2);
  assert.equal(boundedScale(NaN, 0.5), 1);
  assert.equal(boundedScale(0, NaN), 0.25);
  for (const result of [boundedScale(NaN, 0.5), boundedScale(0, NaN), boundedScale(Infinity, 0.5)]) {
    assert.ok(Number.isFinite(result) && result > 0);
  }
});

test("graphPoint converts both axes from client space to logical graph space", () => {
  assert.deepEqual(graphPoint({ x: 250, y: 175 }, { left: 50, top: 25 }, 2), { x: 100, y: 75 });
});

test("scrollCorrection follows a moved midpoint and zoom changes remain reversible", () => {
  const scale = 1.5;
  const zoomedScale = 2;
  const anchor = { x: 310, y: 220 };
  const point = { x: 80, y: 40 };
  const startRect = { left: anchor.x - point.x * scale, top: anchor.y - point.y * scale };
  const zoomedRect = { left: startRect.left, top: startRect.top };

  const moved = { x: anchor.x + 25, y: anchor.y - 40 };
  const zoomCorrection = scrollCorrection(point, moved, zoomedRect, zoomedScale);
  assert.deepEqual(zoomCorrection, { x: 15, y: 60 });
  const afterZoomRect = {
    left: zoomedRect.left - zoomCorrection.x,
    top: zoomedRect.top - zoomCorrection.y,
  };
  assert.deepEqual(
    { x: afterZoomRect.left + point.x * zoomedScale, y: afterZoomRect.top + point.y * zoomedScale },
    moved,
  );

  const reverseCorrection = scrollCorrection(point, anchor, afterZoomRect, scale);
  assert.deepEqual(reverseCorrection, { x: -15, y: -60 });
  assert.deepEqual({
    left: afterZoomRect.left - reverseCorrection.x,
    top: afterZoomRect.top - reverseCorrection.y,
  }, startRect);
});
