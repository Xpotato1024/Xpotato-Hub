// Older touch browsers can dispatch a compatibility mouse click after the last
// touchend. A fresh tap or a real pointer press starts its own activation.
const CLICK_DELAY = 700;

export function bindBranchPinch(plot, {start, move, end}) {
  let pair;
  let claimed = false;
  let browserOwnsGesture = false;
  let ignoreClicksUntil = 0;

  function releasePair() {
    if (pair) end();
    pair = null;
  }

  function touch(event) {
    // touches includes contacts on other cards as well as outside the graph.
    // Each Touch keeps its original target even as its finger moves.
    const contacts = Array.from(event.touches).filter(point => plot.contains(point.target));
    let a = contacts.find(point => point.identifier === pair?.a);
    let b = contacts.find(point => point.identifier === pair?.b);
    if (!a || !b) releasePair();

    if (contacts.length === 0) {
      if (claimed) ignoreClicksUntil = performance.now() + CLICK_DELAY;
      claimed = false;
      browserOwnsGesture = false;
      return;
    }
    if (event.type === "touchstart") ignoreClicksUntil = 0;
    if (event.type === "touchcancel") {
      releasePair();
      browserOwnsGesture = claimed;
      return;
    }
    if (contacts.length < 2 || browserOwnsGesture) return;

    claimed = true;
    if (event.type === "touchstart" || event.type === "touchmove") {
      if (!event.cancelable) {
        // A one-finger scroll may already belong to the compositor.
        browserOwnsGesture = true;
        releasePair();
        return;
      }
      event.preventDefault();
    }

    if (!pair) [a, b] = contacts;
    const distance = Math.hypot(b.clientX - a.clientX, b.clientY - a.clientY);
    const midpoint = {x:(a.clientX + b.clientX) / 2, y:(a.clientY + b.clientY) / 2};
    if (!pair) {
      if (distance === 0) return;
      pair = {a:a.identifier, b:b.identifier, distance};
      start(midpoint);
    } else if (event.type === "touchmove") {
      move(distance / pair.distance, midpoint);
    }
  }

  function guardGesture(event) {
    // WebKit can emit gesturestart before the second touchstart. Cancel the
    // graph's native gesture here; only Touch Events update the scale.
    if (event.cancelable && !browserOwnsGesture) event.preventDefault();
  }

  function guardClick(event) {
    if (event.detail === 0 || (!claimed && performance.now() >= ignoreClicksUntil)) return;
    const fromTouch = event.sourceCapabilities?.firesTouchEvents;
    if (event.pointerType !== "touch" && (fromTouch === false || (event.pointerType && !fromTouch))) return;
    event.preventDefault();
    event.stopPropagation();
  }
  function pointerDown(event) {
    if (event.pointerType === "mouse" || event.pointerType === "pen") ignoreClicksUntil = 0;
  }

  const listeners = [
    ["touchstart", touch, false], ["touchmove", touch, false],
    ["touchend", touch, true], ["touchcancel", touch, true],
    ["gesturestart", guardGesture, false], ["gesturechange", guardGesture, false],
    ["gestureend", guardGesture, false], ["click", guardClick, false],
    ["pointerdown", pointerDown, true],
  ];
  for (const [type, handler, passive] of listeners) {
    plot.addEventListener(type, handler, {capture:true, passive});
  }
  return () => {
    for (const [type, handler] of listeners) plot.removeEventListener(type, handler, {capture:true});
    releasePair();
  };
}
