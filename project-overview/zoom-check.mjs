import {reviewCheckLink} from "./review-check-link.mjs";
import {tasks} from "./demo.mjs";

const output = document.getElementById("result");
const failures = [];
const cases = [];
const taskById = new Map(tasks.map(task => [String(task.id), task]));
const paint = win => new Promise(resolve => win.requestAnimationFrame(() => win.requestAnimationFrame(resolve)));
const record = (target, ok, message) => { if (!ok) target.push(message); };
const rect = element => {
  const {x, y, width, height, top, right, bottom, left} = element.getBoundingClientRect();
  return {x, y, width, height, top, right, bottom, left};
};
const visible = element => Boolean(element && !element.hidden && element.getClientRects().length);
const normalizedText = element => (element?.innerText || element?.textContent || "").replace(/\s+/g, " ").trim();
const nodeSelector = id => `#branch-plot button[data-branch-task="${CSS.escape(id)}"]`;
const mapNodes = doc => [...doc.querySelectorAll("#branch-plot button[data-branch-task]")];
const selectedNode = (doc, id) => doc.querySelector(nodeSelector(id));
const markedSelected = node => node?.getAttribute("aria-pressed") === "true";

async function waitFor(test, label, win, timeoutMs = 5_000) {
  const deadline = performance.now() + timeoutMs;
  while (performance.now() < deadline) {
    try { if (test()) return; } catch { /* a navigation can replace the iframe document */ }
    await new Promise(resolve => win.setTimeout(resolve, 25));
  }
  throw new Error(`Timed out waiting for ${label}`);
}

function externalResources(win) {
  return win.performance.getEntriesByType("resource").map(entry => entry.name).filter(name => {
    if (name.startsWith("data:")) return false;
    try { return new URL(name, win.location.href).origin !== win.location.origin; }
    catch { return true; }
  });
}

function scaleOf(canvas, win) {
  if (!canvas) return NaN;
  const style = win.getComputedStyle(canvas);
  const zoom = Number.parseFloat(style.zoom);
  if (Number.isFinite(zoom) && zoom > 0 && Math.abs(zoom - 1) > 0.001) return zoom;
  const width = canvas.offsetWidth;
  const box = rect(canvas);
  return width > 0 ? box.width / width : NaN;
}

function routeTask(win) {
  return new URL(win.location.href).searchParams.get("task");
}

function assertOverviewRoute(doc, win, taskId, target, label) {
  record(target, doc.querySelector('#nav [data-page="overview"]')?.getAttribute("aria-current") === "page",
    `${label}: overview route is not active`);
  record(target, routeTask(win) === taskId, `${label}: URL lost selected task ${taskId}`);
  const link = new URL(doc.querySelector("#open-task").href);
  record(target, link.searchParams.get("task") === taskId && link.searchParams.get("mode") === "task",
    `${label}: detail link lost selected task ${taskId}`);
  record(target, markedSelected(selectedNode(doc, taskId)),
    `${label}: branch node ${taskId} is not marked selected`);
}

function viewportBox(plot) {
  const box = rect(plot);
  const left = box.left + plot.clientLeft;
  const top = box.top + plot.clientTop;
  return {left, top, right:left + plot.clientWidth, bottom:top + plot.clientHeight,
    width:plot.clientWidth, height:plot.clientHeight};
}

function inside(box, view, tolerance = 2) {
  return box.left >= view.left - tolerance && box.right <= view.right + tolerance &&
    box.top >= view.top - tolerance && box.bottom <= view.bottom + tolerance;
}

function svgPoint(path, distance, win) {
  const local = path.getPointAtLength(distance);
  const matrix = path.getScreenCTM();
  return matrix ? new win.DOMPoint(local.x, local.y).matrixTransform(matrix) : null;
}

function endpointAtPort(point, node, side, tolerance = 3) {
  if (!point || !node) return false;
  const box = rect(node), portX = side === "right" ? box.right : box.left;
  return Math.abs(point.x - portX) <= tolerance && point.y >= box.top - tolerance && point.y <= box.bottom + tolerance;
}

function checkSvgAlignment(doc, win, target, label, measurement) {
  const paths = [...doc.querySelectorAll("#branch-plot svg path[data-from][data-to]")];
  record(target, paths.length > 0, `${label}: SVG dependency routes are missing`);
  const results = [];
  for (const path of paths) {
    let length = 0;
    try { length = path.getTotalLength(); } catch { /* geometry failure is reported below */ }
    record(target, Number.isFinite(length) && length > 0, `${label}: ${path.dataset.from} -> ${path.dataset.to} has no SVG geometry`);
    if (!(length > 0)) continue;
    const source = selectedNode(doc, path.dataset.from), destination = selectedNode(doc, path.dataset.to);
    const start = svgPoint(path, 0, win), end = svgPoint(path, length, win);
    if (source) record(target, endpointAtPort(start, source, "right"),
      `${label}: SVG start misses ${path.dataset.from} after scaling`);
    if (destination) record(target, endpointAtPort(end, destination, "left"),
      `${label}: SVG end misses ${path.dataset.to} after scaling`);
    results.push({from:path.dataset.from, to:path.dataset.to, length});
  }
  measurement.svgRoutes = results;
}

function measureFit(doc, target, label, measurement) {
  const plot = doc.querySelector("#branch-plot"), canvas = plot?.querySelector(".branch-canvas");
  const view = plot && viewportBox(plot);
  const nodes = mapNodes(doc).map(rect);
  record(target, Boolean(canvas && view && nodes.length), `${label}: fitted graph has no canvas or rendered task nodes`);
  if (!canvas || !view || !nodes.length) return;
  const canvasBox = rect(canvas);
  record(target, inside(canvasBox, view), `${label}: scaled canvas does not fit the plot in both dimensions`);
  for (const [index, node] of nodes.entries()) {
    record(target, inside(node, view), `${label}: rendered node ${index + 1} is outside the fitted plot bounds`);
  }
  measurement.fit = {scale:scaleOf(canvas, doc.defaultView), canvas:canvasBox, viewport:view,
    nodeCount:nodes.length, scroll:{left:plot.scrollLeft, top:plot.scrollTop}};
}

function makeTouch(win, identifier, target, x, y) {
  if (typeof win.Touch === "function") {
    try {
      return new win.Touch({identifier, target, clientX:x, clientY:y, screenX:x, screenY:y,
        pageX:x + win.scrollX, pageY:y + win.scrollY, radiusX:1, radiusY:1, rotationAngle:0, force:0.5});
    } catch { /* use a Touch-like payload when this browser cannot construct Touch */ }
  }
  return {identifier, target, clientX:x, clientY:y, screenX:x, screenY:y,
    pageX:x + win.scrollX, pageY:y + win.scrollY, radiusX:1, radiusY:1, rotationAngle:0, force:0.5};
}

function makeTouchEvent(win, type, dispatchTarget, touches, changedTouches) {
  let event, transport = "Event + Touch-like lists";
  const nativeTouches = typeof win.Touch === "function" && touches.every(touch => touch instanceof win.Touch) &&
    changedTouches.every(touch => touch instanceof win.Touch);
  if (nativeTouches && typeof win.TouchEvent === "function") {
    const targetTouches = touches.filter(touch => touch.target === dispatchTarget || dispatchTarget.contains?.(touch.target));
    try {
      event = new win.TouchEvent(type, {bubbles:true, cancelable:true, view:win,
        touches, targetTouches, changedTouches});
      transport = "TouchEvent";
    } catch { /* Firefox and desktop builds may not expose a constructible TouchEvent */ }
  }
  if (!event) {
    event = new win.Event(type, {bubbles:true, cancelable:true});
    Object.defineProperties(event, {
      touches:{value:touches}, targetTouches:{value:touches}, changedTouches:{value:changedTouches},
    });
  }
  dispatchTarget.dispatchEvent(event);
  return {event, transport};
}

function makeCompatClick(win) {
  if (typeof win.PointerEvent === "function") {
    try { return {event:new win.PointerEvent("click", {bubbles:true, cancelable:true, detail:1,
      pointerType:"touch", isPrimary:true}), transport:"PointerEvent(pointerType=touch)"}; }
    catch { /* use the legacy compatibility mouse event */ }
  }
  return {event:new win.MouseEvent("click", {bubbles:true, cancelable:true, detail:1, view:win}),
    transport:"MouseEvent(detail=1)"};
}

function nodeCenters(nodes) {
  return nodes.map(node => {
    const box = rect(node);
    return {node, x:box.left + box.width / 2, y:box.top + box.height / 2};
  });
}

function closestPair(points) {
  let pair = null, best = Infinity;
  for (let i = 0; i < points.length; i++) for (let j = i + 1; j < points.length; j++) {
    const distance = Math.hypot(points[j].x - points[i].x, points[j].y - points[i].y);
    if (distance > 8 && distance < best) { best = distance; pair = [points[i], points[j]]; }
  }
  return pair;
}

async function checkTouchGestures(doc, win, target, measurement) {
  const plot = doc.querySelector("#branch-plot"), controls = doc.querySelector(".branch-scale-controls");
  const nodes = mapNodes(doc), pair = closestPair(nodeCenters(nodes));
  if (!plot || !controls || !pair) throw new Error("Touch probe needs the plot, outside controls, and two distinct nodes");
  const [first, second] = pair;
  record(target, first.node !== second.node, "touch probe did not use distinct task nodes");
  const touched = new Set();
  const dispatch = (type, element, active, changed) => {
    const result = makeTouchEvent(win, type, element, active, changed);
    touched.add(result.transport);
    record(target, result.event.cancelable, `${type} event was not cancelable`);
    return result.event;
  };
  const single = makeTouch(win, 21, first.node, first.x, first.y);
  const singleStart = dispatch("touchstart", first.node, [single], [single]);
  const singleMove = dispatch("touchmove", plot, [makeTouch(win, 21, first.node, first.x + 3, first.y + 2)],
    [makeTouch(win, 21, first.node, first.x + 3, first.y + 2)]);
  record(target, !singleStart.defaultPrevented && !singleMove.defaultPrevented,
    "single-finger input inside the plot was prevented");
  dispatch("touchend", plot, [], [single]);

  const baseScale = scaleOf(plot.querySelector(".branch-canvas"), win);
  const centerX = (first.x + second.x) / 2, centerY = (first.y + second.y) / 2;
  const canvasBefore = rect(plot.querySelector(".branch-canvas"));
  const anchorFraction = {x:(centerX - canvasBefore.left) / canvasBefore.width,
    y:(centerY - canvasBefore.top) / canvasBefore.height};
  const dx = second.x - first.x, dy = second.y - first.y;
  const plotBox = viewportBox(plot);
  const towardX = Math.sign(plotBox.left + plotBox.width / 2 - centerX);
  const towardY = Math.sign(plotBox.top + plotBox.height / 2 - centerY);
  const movedCenter = {x:centerX + 7 * towardX, y:centerY + 7 * towardY};
  const movedVector = {x:dx * 1.18, y:dy * 1.18};
  const nextFirst = makeTouch(win, 31, first.node, movedCenter.x - movedVector.x / 2, movedCenter.y - movedVector.y / 2);
  const nextSecond = makeTouch(win, 32, second.node, movedCenter.x + movedVector.x / 2, movedCenter.y + movedVector.y / 2);
  const touchA = makeTouch(win, 31, first.node, first.x, first.y);
  const startOne = dispatch("touchstart", first.node, [touchA], [touchA]);
  const touchB = makeTouch(win, 32, second.node, second.x, second.y);
  const startTwo = dispatch("touchstart", second.node, [touchA, touchB], [touchB]);
  record(target, !startOne.defaultPrevented, "first finger was canceled before a pinch began");
  record(target, startTwo.defaultPrevented, "second finger did not claim/cancel the in-plot pinch");
  const move = dispatch("touchmove", plot, [nextFirst, nextSecond], [nextFirst, nextSecond]);
  record(target, move.defaultPrevented, "cancelable two-finger touchmove was not prevented");
  await paint(win);
  const canvasAfter = rect(plot.querySelector(".branch-canvas"));
  const nextScale = scaleOf(plot.querySelector(".branch-canvas"), win);
  const anchored = {x:canvasAfter.left + anchorFraction.x * canvasAfter.width,
    y:canvasAfter.top + anchorFraction.y * canvasAfter.height};
  record(target, Number.isFinite(nextScale) && nextScale > baseScale + 0.005,
    "two-finger movement did not change canvas zoom");
  function anchoredOrClamped(delta, scroll, maximum) {
    return Math.abs(delta) <= 5 || (delta > 0 && scroll >= maximum - 1) ||
      (delta < 0 && scroll <= 1);
  }
  record(target,
    anchoredOrClamped(anchored.x - movedCenter.x, plot.scrollLeft, plot.scrollWidth - plot.clientWidth) &&
    anchoredOrClamped(anchored.y - movedCenter.y, plot.scrollTop, plot.scrollHeight - plot.clientHeight),
    "moving pinch centroid did not remain over the same rendered canvas point");
  measurement.pinch = {transport:[...touched], nodes:[first.node.dataset.branchTask, second.node.dataset.branchTask],
    baseScale, nextScale, center:{x:centerX,y:centerY}, movedCenter, anchored};

  const held = makeTouch(win, 32, second.node, nextSecond.clientX, nextSecond.clientY);
  dispatch("touchend", plot, [held], [nextFirst]);
  const heldMoved = makeTouch(win, 32, second.node, held.clientX + 5, held.clientY + 3);
  dispatch("touchmove", plot, [heldMoved], [heldMoved]);
  await paint(win);
  const heldScale = scaleOf(plot.querySelector(".branch-canvas"), win);
  record(target, Math.abs(heldScale - nextScale) <= 0.01,
    "a held finger after pinch end continued changing zoom");
  dispatch("touchcancel", plot, [], [heldMoved]);

  const controlsTarget = controls.querySelector('button[data-zoom="fit"]');
  const outsideTouch = makeTouch(win, 41, controlsTarget, rect(controlsTarget).left + 3, rect(controlsTarget).top + 3);
  const outsideStart = dispatch("touchstart", controlsTarget, [outsideTouch], [outsideTouch]);
  const outsideMove = dispatch("touchmove", controlsTarget,
    [makeTouch(win, 41, controlsTarget, outsideTouch.clientX + 4, outsideTouch.clientY + 4)],
    [makeTouch(win, 41, controlsTarget, outsideTouch.clientX + 4, outsideTouch.clientY + 4)]);
  record(target, !outsideStart.defaultPrevented && !outsideMove.defaultPrevented,
    "touch input outside the plot was prevented");
  dispatch("touchend", controlsTarget, [], [outsideTouch]);

  const beforeLegacy = scaleOf(plot.querySelector(".branch-canvas"), win);
  for (const [index, type] of ["gesturestart", "gesturechange", "gestureend"].entries()) {
    const gesture = new win.Event(type, {bubbles:true, cancelable:true});
    Object.defineProperties(gesture, {scale:{value:index === 0 ? 1 : 1.18}, rotation:{value:0}});
    plot.dispatchEvent(gesture);
    record(target, gesture.defaultPrevented, `${type} inside the plot was not scoped-canceled`);
    const outside = new win.Event(type, {bubbles:true, cancelable:true});
    controlsTarget.dispatchEvent(outside);
    record(target, !outside.defaultPrevented, `${type} outside the plot was canceled`);
  }
  await paint(win);
  const afterLegacy = scaleOf(plot.querySelector(".branch-canvas"), win);
  record(target, Math.abs(afterLegacy - beforeLegacy) <= 0.01,
    "iOS-like gesture events duplicated or changed the pinch zoom");

  const beforeClickTask = routeTask(win);
  const stray = makeCompatClick(win);
  const strayAllowed = second.node.dispatchEvent(stray.event);
  measurement.compatClickTransport = stray.transport;
  record(target, !strayAllowed && stray.event.defaultPrevented,
    "pinch compatibility click was not canceled");
  await paint(win);
  record(target, routeTask(win) === beforeClickTask,
    "pinch compatibility click changed the selected route");

  const keyboardClick = new win.MouseEvent("click", {bubbles:true, cancelable:true, detail:0, view:win});
  second.node.dispatchEvent(keyboardClick);
  await paint(win);
  record(target, !keyboardClick.defaultPrevented,
    "detail=0 keyboard-style click was suppressed with touch compatibility clicks");
  record(target, routeTask(win) === second.node.dataset.branchTask && markedSelected(second.node),
    "detail=0 keyboard-style click did not select the task");
  record(target, doc.activeElement === second.node,
    "keyboard-style selection did not focus the selected branch node");
  checkSvgAlignment(doc, win, target, "after touch zoom", measurement);
}

async function followAndReturnReview(iframe, target, measurement) {
  const app = iframe.contentDocument, win = iframe.contentWindow;
  const before = app.querySelector("#branch-plot");
  const original = {left:before.scrollLeft, top:before.scrollTop, scale:scaleOf(before.querySelector(".branch-canvas"), win)};
  app.querySelector("#open-task").click();
  await paint(win);
  const link = reviewCheckLink(app);
  const loadedReview = new Promise(resolve => iframe.addEventListener("load", resolve, {once:true}));
  link.click();
  await loadedReview;
  const reviewDoc = iframe.contentDocument;
  record(target, Boolean(reviewDoc.querySelector("#review-context")), "review route did not load");
  const backLink = reviewDoc.querySelector("#back-to-map");
  record(target, Boolean(backLink), "review page has no explicit map return link");
  if (!backLink) return;
  const taskId = "task:viewer:sim:pr:122";
  const detailURL = new URL(backLink.href);
  record(target, detailURL.searchParams.get("task") === taskId && detailURL.hash === "#page-name",
    "exercise return does not target the selected task");
  iframe.contentWindow.history.back();
  await waitFor(() => visible(iframe.contentDocument?.querySelector("#task-detail")), "browser back to task detail", window);
  const returned = iframe.contentDocument, returnedWin = iframe.contentWindow;
  await paint(returnedWin);
  record(target, routeTask(returnedWin) === taskId && visible(returned.querySelector("#task-detail")) &&
    returned.activeElement === returned.querySelector("#page-name"), "review return did not restore the focused task detail");
  record(target, normalizedText(returned.querySelector("#page-name")).includes(taskById.get(taskId).title),
    "review return did not restore selected task details");
  measurement.reviewReturn = new URL(returnedWin.location.href).search;
  returned.querySelector("#task-back").click();
  await paint(returnedWin);
  assertOverviewRoute(returned, returnedWin, taskId, target, "return to source graph");
  const restored = returned.querySelector("#branch-plot");
  record(target, Math.abs(scaleOf(restored.querySelector(".branch-canvas"), returnedWin) - original.scale) < 0.015 &&
    Math.abs(restored.scrollLeft - original.left) <= 2 && Math.abs(restored.scrollTop - original.top) <= 2,
    "graph position or zoom changed after detail and review");
}

async function openApp(iframe, width, scale) {
  const loaded = new Promise((resolve, reject) => {
    iframe.addEventListener("load", resolve, {once:true});
    iframe.addEventListener("error", reject, {once:true});
  });
  const address = new URL("./index.html", location.href);
  address.search = new URLSearchParams({project:"*", view:"overview", mode:"branch", task:"HUB-024"}).toString();
  iframe.src = address.href;
  document.body.append(iframe);
  await loaded;
  const doc = iframe.contentDocument, win = iframe.contentWindow;
  doc.documentElement.style.fontSize = `${16 * scale / 100}px`;
  await paint(win);
  await waitFor(() => doc.querySelector("#branch-plot .branch-canvas") &&
    doc.querySelector('#branch-plot button[data-branch-task="HUB-024"]'), "real branch diagram", win);
  return {doc, win};
}

async function runCase(width, scale, runTouch, runReview) {
  const localFailures = [];
  const measurement = {width, rootTextScalePercent:scale};
  const iframe = document.createElement("iframe");
  iframe.title = `Xpotato Hub zoom ${width}px ${scale}%`;
  iframe.style.cssText = `border:0;height:1200px;width:${width}px;position:absolute;left:-10000px;top:0`;
  try {
    const {doc, win} = await openApp(iframe, width, scale);
    const label = `${width}/${scale}`;
    record(localFailures, win.innerWidth === width, `${label}: iframe CSS viewport width mismatch`);
    record(localFailures, win.location.origin === location.origin, `${label}: app is not same-origin with the fixture`);
    for (const resource of externalResources(win)) localFailures.push(`${label}: external browser request ${resource}`);
    assertOverviewRoute(doc, win, "HUB-024", localFailures, label);

    const plot = doc.querySelector("#branch-plot"), canvas = plot?.querySelector(".branch-canvas");
    const controls = doc.querySelector(".branch-scale-controls");
    const zoomOut = controls?.querySelector('button[data-zoom="out"]');
    const zoomIn = controls?.querySelector('button[data-zoom="in"]');
    const reset = controls?.querySelector('button[data-zoom="reset"]');
    const fit = controls?.querySelector('button[data-zoom="fit"]');
    record(localFailures, Boolean(plot && canvas), `${label}: native branch plot or scaled canvas is missing`);
    record(localFailures, Boolean(controls && !plot.contains(controls)), `${label}: scale controls are missing or inside the scroll region`);
    const plotStyle = plot && win.getComputedStyle(plot);
    record(localFailures, Boolean(plotStyle && ["auto", "scroll"].includes(plotStyle.overflowX) &&
      ["auto", "scroll"].includes(plotStyle.overflowY) && plot.tabIndex >= 0),
      `${label}: branch plot is not a focusable native two-axis scroll region`);
    record(localFailures, [zoomOut, zoomIn, reset, fit].every(button =>
      button?.localName === "button" && button.type === "button" && button.tabIndex >= 0 && visible(button)),
      `${label}: zoom controls are not visible focusable buttons`);
    record(localFailures, normalizedText(fit) === "" && fit.getAttribute("aria-label")?.includes("全体表示") && Boolean(fit.querySelector("svg[aria-hidden=true]")), `${label}: fit control is not an accessible icon-only button`);
    record(localFailures, /\d+(?:\.\d+)?\s*%/.test(normalizedText(reset)),
      `${label}: reset control does not show the current zoom percentage`);
    record(localFailures, mapNodes(doc).length === tasks.length,
      `${label}: all-project branch graph is incomplete (${mapNodes(doc).length}/${tasks.length} task nodes)`);
    measurement.nodeCount = mapNodes(doc).length;

    await waitFor(() => [...doc.querySelectorAll("#branch-plot svg path[data-from][data-to]")].length > 0,
      `${label} SVG routes`, win);
    const startScale = scaleOf(canvas, win);
    zoomIn.focus();
    zoomIn.click();
    await waitFor(() => scaleOf(canvas, win) > startScale + 0.005, `${label} zoom in`, win);
    const inScale = scaleOf(canvas, win);
    record(localFailures, doc.activeElement === zoomIn, `${label}: zoom-in activation lost control focus`);
    record(localFailures, /\d+(?:\.\d+)?\s*%/.test(normalizedText(reset)),
      `${label}: zoom reset label stopped showing the current percentage`);
    checkSvgAlignment(doc, win, localFailures, `${label} zoom in`, measurement);

    zoomOut.focus();
    zoomOut.click();
    await waitFor(() => scaleOf(canvas, win) < inScale - 0.005, `${label} zoom out`, win);
    checkSvgAlignment(doc, win, localFailures, `${label} zoom out`, measurement);
    reset.focus();
    reset.click();
    await waitFor(() => Math.abs(scaleOf(canvas, win) - 1) < 0.015, `${label} zoom reset`, win);
    record(localFailures, doc.activeElement === reset, `${label}: reset activation lost control focus`);
    record(localFailures, /100(?:\.0+)?\s*%/.test(normalizedText(reset)),
      `${label}: reset does not visibly report 100%`);
    assertOverviewRoute(doc, win, "HUB-024", localFailures, `${label} after zoom controls`);

    fit.focus();
    fit.click();
    await paint(win);
    measureFit(doc, localFailures, `${label} fit`, measurement);
    record(localFailures, doc.activeElement === fit, `${label}: fit activation lost control focus`);
    checkSvgAlignment(doc, win, localFailures, `${label} fit`, measurement);

    const resizedWidth = width === 320 ? 390 : 320;
    iframe.style.width = `${resizedWidth}px`;
    await waitFor(() => win.innerWidth === resizedWidth, `${label} iframe resize`, win);
    await paint(win);
    fit.focus();
    fit.click();
    await paint(win);
    record(localFailures, doc.documentElement.scrollWidth <= resizedWidth + 1 &&
      doc.body.scrollWidth <= resizedWidth + 1, `${label} after resize: page has horizontal overflow outside the plot`);
    measureFit(doc, localFailures, `${label} fit after resize to ${resizedWidth}px`, measurement);
    checkSvgAlignment(doc, win, localFailures, `${label} after resize`, measurement);
    assertOverviewRoute(doc, win, "HUB-024", localFailures, `${label} after resize`);

    const candidate = selectedNode(doc, "HUB-025");
    record(localFailures, Boolean(candidate), `${label}: selectable regression task HUB-025 is missing`);
    candidate?.click();
    await paint(win);
    assertOverviewRoute(doc, win, "HUB-025", localFailures, `${label} after task activation`);
    record(localFailures, doc.activeElement === candidate,
      `${label}: task activation did not move focus to the selected node`);
    record(localFailures, normalizedText(doc.querySelector("#branch-selection"))
      .includes(taskById.get("HUB-025")?.title || ""), `${label}: task activation did not update selected details`);
    candidate && selectedNode(doc, "HUB-024")?.click();
    await paint(win);
    assertOverviewRoute(doc, win, "HUB-024", localFailures, `${label} restored task`);

    if (runTouch) await checkTouchGestures(doc, win, localFailures, measurement);
    if (runReview) {
      selectedNode(doc, "task:viewer:sim:pr:122")?.click();
      await paint(win);
      await followAndReturnReview(iframe, localFailures, measurement);
    }

    const finalDoc = iframe.contentDocument, finalWin = iframe.contentWindow;
    const finalWidth = finalDoc.documentElement.clientWidth;
    record(localFailures, finalDoc.documentElement.scrollWidth <= finalWidth + 1 &&
      finalDoc.body.scrollWidth <= finalWidth + 1, `${label}: page overflowed horizontally after state changes`);
    measurement.finalSelection = routeTask(finalWin);
    measurement.finalFocus = finalDoc.activeElement?.id || finalDoc.activeElement?.dataset?.branchTask || finalDoc.activeElement?.localName;
    measurement.failures = localFailures;
  } catch (error) {
    localFailures.push(`${width}/${scale}: ${error?.stack || error}`);
  } finally {
    iframe.remove();
  }
  failures.push(...localFailures);
  cases.push({width, rootTextScalePercent:scale, outcome:localFailures.length ? "FAIL" : "PASS", failures:localFailures, measurement});
}

for (const width of [320, 390]) {
  for (const scale of [100, 200]) {
    await runCase(width, scale, width === 320 && scale === 100, width === 320 && scale === 100);
  }
}

output.dataset.outcome = failures.length ? "FAIL" : "PASS";
output.className = output.dataset.outcome === "PASS" ? "pass" : "fail";
output.textContent = JSON.stringify({
  outcome:output.dataset.outcome,
  source:"same-origin index.html, app.mjs, ui/branch-diagram.mjs, demo.mjs",
  viewports:[320, 390],
  rootTextScalePercent:[100, 200],
  inputTransport:[...new Set(cases.flatMap(testCase => testCase.measurement.pinch?.transport || []))],
  syntheticLimitations:"DOM-dispatched touch and gesture events exercise app listeners but do not reproduce trusted hardware input or native browser scroll/click synthesis.",
  verified:["all-project rendered bounds fit width and height before and after iframe resize", "scaled SVG route endpoints",
    "native scroll region and visible zoom/reset/fit controls", "zoom in, zoom out, reset percentage, and focusable button activation",
    "single-finger and outside touch default behavior", "distinct-node pinch, moving centroid anchor, held finger, touchcancel, compatibility-click suppression",
    "scoped iOS gesture cancellation without duplicate zoom", "route, selected task, detail, focus, and review return"],
  cases,
  failures,
}, null, 2);
