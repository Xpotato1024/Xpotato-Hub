function metric(value) {
  return Number.isFinite(value) && value > 0;
}

/** Return the largest scale that fits the content without enlarging it. */
export function fitScale(contentWidth, contentHeight, viewWidth, viewHeight) {
  if (![contentWidth, contentHeight, viewWidth, viewHeight].every(metric)) return 1;
  const scale = Math.min(1, viewWidth / contentWidth, viewHeight / contentHeight);
  return scale > 0 ? scale : Number.MIN_VALUE;
}

/** Keep zoom within its fit-aware minimum and the shared maximum. */
export function boundedScale(scale, fit) {
  const safeFit = metric(fit) ? fit : 1;
  const minimum = Math.min(0.25, safeFit);
  const requested = Number.isFinite(scale) ? scale : 1;
  return Math.min(2, Math.max(minimum, requested));
}

/** Convert client-space coordinates to coordinates in the logical graph. */
export function graphPoint(clientPoint, canvasRect, scale) {
  return {
    x: (clientPoint.x - canvasRect.left) / scale,
    y: (clientPoint.y - canvasRect.top) / scale,
  };
}

/** Return the scroll delta that moves the logical point onto its client anchor. */
export function scrollCorrection(point, clientPoint, newCanvasRect, newScale) {
  return {
    x: newCanvasRect.left + point.x * newScale - clientPoint.x,
    y: newCanvasRect.top + point.y * newScale - clientPoint.y,
  };
}
