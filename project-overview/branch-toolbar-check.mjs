import {tasks} from "./demo.mjs";

const output = document.getElementById("result");
const failures = [];
const cases = [];
const nodes = doc => [...doc.querySelectorAll("#branch-plot button[data-branch-task]")];
const rect = element => {
  const {x, y, width, height, top, right, bottom, left} = element.getBoundingClientRect();
  return {x, y, width, height, top, right, bottom, left};
};
const visible = element => Boolean(element && !element.hidden && element.getClientRects().length);
const scaleOf = (canvas, win) => {
  if (!canvas) return NaN;
  const zoom = Number.parseFloat(win.getComputedStyle(canvas).zoom);
  if (Number.isFinite(zoom) && zoom > 0 && Math.abs(zoom - 1) > 0.001) return zoom;
  return canvas.offsetWidth > 0 ? rect(canvas).width / canvas.offsetWidth : NaN;
};
const paint = win => new Promise(resolve => win.requestAnimationFrame(() => win.requestAnimationFrame(resolve)));
const record = (target, ok, message) => { if (!ok) target.push(message); };
const inside = (box, bounds, tolerance = 1) => box.left >= bounds.left - tolerance &&
  box.right <= bounds.right + tolerance && box.top >= bounds.top - tolerance && box.bottom <= bounds.bottom + tolerance;
const sameBox = (a, b, tolerance = 1) => ["left", "right", "top", "bottom"].every(key =>
  Math.abs(a[key] - b[key]) <= tolerance);

function viewportBox(plot) {
  const box = rect(plot);
  const left = box.left + plot.clientLeft, top = box.top + plot.clientTop;
  return {left, top, right:left + plot.clientWidth, bottom:top + plot.clientHeight,
    width:plot.clientWidth, height:plot.clientHeight};
}

async function waitFor(test, label, win, timeoutMs = 5_000) {
  const deadline = performance.now() + timeoutMs;
  while (performance.now() < deadline) {
    try { if (test()) return; } catch { /* a route render can replace app state */ }
    await new Promise(resolve => win.setTimeout(resolve, 25));
  }
  throw new Error(`Timed out waiting for ${label}`);
}

function toolbarGeometry(doc, target, label, measurement) {
  const frame = doc.querySelector(".branch-diagram-frame");
  const controls = frame?.querySelector(":scope > .branch-scale-controls");
  const plot = frame?.querySelector(":scope > #branch-plot");
  const canvas = plot?.querySelector(".branch-canvas");
  const buttons = ["out", "reset", "in", "fit"].map(action =>
    controls?.querySelector(`button[data-zoom="${action}"]`));
  record(target, Boolean(frame && controls && plot && canvas && controls.parentElement === frame && plot.parentElement === frame),
    `${label}: toolbar controls and original plot are not siblings inside .branch-diagram-frame`);
  if (!frame || !controls || !plot || !canvas || buttons.some(button => !button)) return null;

  controls.scrollIntoView({block:"center", inline:"nearest"});
  const frameBox = rect(frame), controlsBox = rect(controls), plotBox = rect(plot);
  record(target, inside(controlsBox, frameBox) && inside(plotBox, frameBox),
    `${label}: toolbar or plot is outside the diagram frame`);
  const gutter = plot.offsetWidth - plot.clientWidth;
  const rightGap = plotBox.right - controlsBox.right, bottomGap = plotBox.bottom - controlsBox.bottom;
  record(target, inside(controlsBox, plotBox) && rightGap > 0 && rightGap <= gutter + 12 &&
    bottomGap > 0 && bottomGap <= gutter + 12 && controlsBox.width < plotBox.width,
    `${label}: controls are not floating inside the lower-right corner`);

  const [, reset, zoomIn, fit] = buttons;
  record(target, buttons.every(button => button.localName === "button" && button.type === "button" &&
    button.tabIndex >= 0 && visible(button)), `${label}: toolbar actions are not visible focusable buttons`);
  for (const [action, button] of ["out", "reset", "in", "fit"].map((action, index) => [action, buttons[index]])) {
    const box = rect(button);
    record(target, inside(box, controlsBox) && doc.defaultView.getComputedStyle(button).touchAction === "none",
      `${label}: ${action} is outside the group or lost its rapid-tap touch action`);
    record(target, box.width >= 44 && box.height >= 44, `${label}: ${action} target is smaller than 44px`);
    const hit = doc.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2);
    record(target, Boolean(hit && (hit === button || button.contains(hit))), `${label}: ${action} center does not hit its button`);
  }

  const icon = fit.querySelector("svg");
  const iconLabel = fit.getAttribute("aria-label")?.trim() || "";
  const fitTextNodes = [...fit.childNodes].filter(node => node.nodeType === doc.defaultView.Node.TEXT_NODE && node.textContent.trim());
  record(target, Boolean(icon && icon.getAttribute("aria-hidden") === "true" && icon.getAttribute("viewBox")),
    `${label}: fit action has no hidden SVG icon`);
  record(target, Boolean(icon && inside(rect(icon), rect(fit)) && inside(rect(icon), frameBox)),
    `${label}: fit icon is outside its button or diagram frame`);
  record(target, Boolean(iconLabel && fit.title === iconLabel && iconLabel.includes("全体") && iconLabel.includes("表示")),
    `${label}: icon-only fit action lost its Japanese full-graph accessible name or title`);
  record(target, fitTextNodes.length === 0 && !fit.querySelector("svg text"),
    `${label}: fit action shows a visible text label beside its icon`);

  measurement.toolbar = {frame:frameBox, controls:controlsBox, plot:plotBox,
    fitIcon:icon ? rect(icon) : null, targetSizes:buttons.map(button => {
      const box = rect(button); return {width:box.width, height:box.height};
    }), nodeCount:nodes(doc).length};
  return {frame, controls, plot, canvas, reset, zoomIn, fit};
}

function checkFit(doc, win, target, label, measurement) {
  const plot = doc.querySelector("#branch-plot"), canvas = plot?.querySelector(".branch-canvas");
  const view = plot && viewportBox(plot), renderedNodes = nodes(doc);
  record(target, Boolean(plot && canvas && view && renderedNodes.length === tasks.length),
    `${label}: all-project graph nodes are missing`);
  if (!plot || !canvas || !view) return;
  const surface = plot.parentElement.querySelector(".branch-scale-controls");
  record(target, rect(canvas).bottom <= rect(surface).top + 1, `${label}: toolbar masks the fitted graph`);
  record(target, inside(rect(canvas), view), `${label}: fitted canvas is outside the plot viewport`);
  const style = win.getComputedStyle(plot), scale = scaleOf(canvas, win);
  const expected = Math.min(1,
    (view.width - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight) - 1) / canvas.offsetWidth,
    (view.height - parseFloat(style.paddingTop) - parseFloat(style.paddingBottom) - 1) / canvas.offsetHeight);
  record(target, Math.abs(scale - expected) < 0.002, `${label}: scale has not fitted the current viewport`);
  for (const [index, node] of renderedNodes.entries()) {
    record(target, inside(rect(node), view), `${label}: fitted node ${index + 1} is outside the plot viewport`);
  }
  record(target, doc.documentElement.scrollWidth <= doc.documentElement.clientWidth + 1 &&
    doc.body.scrollWidth <= doc.documentElement.clientWidth + 1, `${label}: app page overflows horizontally`);
  measurement.fit = {scale:scaleOf(canvas, win), nodeCount:renderedNodes.length,
    scroll:{left:plot.scrollLeft, top:plot.scrollTop}};
}

function activateFitAtPhysicalCenter(doc, win, fit, target, label) {
  const box = rect(fit), x = box.left + box.width / 2, y = box.top + box.height / 2;
  const hit = doc.elementFromPoint(x, y);
  record(target, Boolean(hit && (hit === fit || fit.contains(hit))), `${label}: fit icon center is not hit-testable`);
  if (hit && (hit === fit || fit.contains(hit))) {
    hit.dispatchEvent(new win.MouseEvent("click", {bubbles:true, cancelable:true, view:win, clientX:x, clientY:y}));
  }
}

async function checkPanAndZoom(doc, win, target, label, measurement) {
  const state = toolbarGeometry(doc, target, label, measurement);
  if (!state) return;
  const {plot, controls, zoomIn, fit} = state;
  let zoomSteps = 0;
  for (let step = 0; step < 16; step++) {
    const beforeScale = scaleOf(state.canvas, win), beforeToolbar = rect(controls);
    zoomIn.click();
    await paint(win);
    const afterScale = scaleOf(state.canvas, win);
    if (afterScale <= beforeScale + 0.005) break;
    zoomSteps++;
    record(target, sameBox(beforeToolbar, rect(controls)), `${label}: toolbar moved during graph zoom`);
    if (plot.scrollWidth > plot.clientWidth + 1 && plot.scrollHeight > plot.clientHeight + 1) break;
  }

  const maxLeft = plot.scrollWidth - plot.clientWidth, maxTop = plot.scrollHeight - plot.clientHeight;
  record(target, maxLeft > 1 && maxTop > 1, `${label}: zoomed graph does not scroll on both axes`);
  const beforePan = rect(controls);
  if (maxLeft > 1 && maxTop > 1) {
    plot.scrollLeft = maxLeft;
    plot.scrollTop = maxTop;
    await paint(win);
    record(target, plot.scrollLeft > 0 && plot.scrollTop > 0, `${label}: DOM pan did not move both scroll axes`);
    record(target, sameBox(beforePan, rect(controls)), `${label}: toolbar moved during two-axis graph scrolling`);
    record(target, rect(state.canvas).bottom <= rect(controls).top + 1,
      `${label}: last row cannot be panned above the controls`);
    toolbarGeometry(doc, target, `${label} after pan`, measurement);

    const selected = plot.querySelector('[aria-pressed="true"]');
    const last = nodes(doc).sort((a, b) => rect(b).bottom - rect(a).bottom || rect(b).right - rect(a).right)[0];
    plot.scrollTop = plot.scrollLeft = 0;
    last.click();
    await paint(win);
    const bounds = viewportBox(plot);
    bounds.bottom = rect(controls).top;
    record(target, doc.activeElement === last && inside(rect(last), bounds),
      `${label}: selected last-row card was not revealed above the controls`);
    selected.click();
    await paint(win);
  }

  const beforeZoom = rect(controls), scaleBeforeExtraZoom = scaleOf(state.canvas, win);
  zoomIn.click();
  await paint(win);
  const scaleAfterExtraZoom = scaleOf(state.canvas, win);
  if (scaleAfterExtraZoom > scaleBeforeExtraZoom + 0.005) {
    record(target, sameBox(beforeZoom, rect(controls)), `${label}: toolbar moved during zoom after pan`);
  }
  measurement.motion = {zoomSteps, maxScroll:{left:maxLeft, top:maxTop},
    scaleAfterZoom:scaleOf(state.canvas, win), toolbarAfterPan:rect(controls)};

  activateFitAtPhysicalCenter(doc, win, fit, target, label);
  await paint(win);
  record(target, fit.getAttribute("aria-pressed") === "true", `${label}: physical fit activation did not select fit mode`);
  checkFit(doc, win, target, `${label} fit restore`, measurement);
  toolbarGeometry(doc, target, `${label} fit restore`, measurement);
}

async function checkHistoryReturn(doc, win, target, label, measurement) {
  const state = toolbarGeometry(doc, target, label, measurement);
  if (!state) return;
  const {plot, canvas, reset, zoomIn} = state;
  reset.click();
  zoomIn.click();
  await paint(win);
  const beforeScale = scaleOf(canvas, win);
  record(target, Math.abs(beforeScale - 1) > 0.01, `${label}: history probe did not use non-default magnification`);
  const left = Math.min(32, Math.max(0, plot.scrollWidth - plot.clientWidth));
  const top = Math.min(32, Math.max(0, plot.scrollHeight - plot.clientHeight));
  plot.scrollLeft = left;
  plot.scrollTop = top;
  await paint(win);
  const before = {scale:scaleOf(canvas, win), left:plot.scrollLeft, top:plot.scrollTop};

  const detailsLink = doc.querySelector('#branch-view a[href*="mode=task"]');
  record(target, Boolean(detailsLink && visible(detailsLink)), `${label}: selected task has no in-app details link`);
  if (!detailsLink) return;
  detailsLink.click();
  await waitFor(() => visible(doc.querySelector("#task-detail")), `${label} task details route`, win);
  win.history.back();
  await waitFor(() => visible(doc.querySelector("#branch-plot")) &&
    doc.querySelector('#nav [data-page="overview"]')?.getAttribute("aria-current") === "page",
  `${label} browser Back to overview`, win);
  await paint(win);

  const returnedPlot = doc.querySelector("#branch-plot"), returnedCanvas = returnedPlot?.querySelector(".branch-canvas");
  record(target, Math.abs(scaleOf(returnedCanvas, win) - before.scale) <= 0.015,
    `${label}: browser Back did not preserve non-default graph magnification`);
  record(target, Math.abs(returnedPlot.scrollLeft - before.left) <= 1 && Math.abs(returnedPlot.scrollTop - before.top) <= 1,
    `${label}: browser Back did not restore graph pan position`);
  record(target, new URL(win.location.href).searchParams.get("task") === "HUB-024" &&
    doc.querySelector('#branch-plot button[data-branch-task="HUB-024"]')?.getAttribute("aria-pressed") === "true",
  `${label}: browser Back lost the selected overview task`);
  toolbarGeometry(doc, target, `${label} after history return`, measurement);
  measurement.historyReturn = {before, after:{scale:scaleOf(returnedCanvas, win),
    left:returnedPlot.scrollLeft, top:returnedPlot.scrollTop}};
}

async function runCase(width, textScale) {
  const localFailures = [];
  const measurement = {width, textScalePercent:textScale};
  const iframe = document.createElement("iframe");
  iframe.title = `Branch toolbar ${width}px ${textScale}%`;
  iframe.style.cssText = `border:0;height:1200px;width:${width}px;position:absolute;left:-10000px;top:0`;
  try {
    const loaded = new Promise((resolve, reject) => {
      iframe.addEventListener("load", resolve, {once:true});
      iframe.addEventListener("error", reject, {once:true});
    });
    const url = new URL("./index.html", location.href);
    url.search = new URLSearchParams({project:"*", view:"overview", mode:"branch", task:"HUB-024"}).toString();
    iframe.src = url.href;
    document.body.append(iframe);
    await loaded;
    let doc = iframe.contentDocument, win = iframe.contentWindow;
    doc.documentElement.style.fontSize = `${16 * textScale / 100}px`;
    await paint(win);
    await waitFor(() => doc.querySelector("#branch-plot .branch-canvas"), `${width}/${textScale} branch graph`, win);
    record(localFailures, win.innerWidth === width && win.location.origin === location.origin,
      `${width}/${textScale}: app iframe viewport or same-origin check failed`);

    const state = toolbarGeometry(doc, localFailures, `${width}/${textScale}`, measurement);
    if (!state) throw new Error("diagram frame or toolbar controls are missing");
    const plotStyle = win.getComputedStyle(state.plot);
    record(localFailures, ["auto", "scroll"].includes(plotStyle.overflowX) && ["auto", "scroll"].includes(plotStyle.overflowY) &&
      state.plot.tabIndex >= 0, `${width}/${textScale}: original plot is not a focusable native two-axis scrollport`);
    record(localFailures, nodes(doc).length === tasks.length,
      `${width}/${textScale}: branch graph is incomplete (${nodes(doc).length}/${tasks.length})`);

    state.fit.click();
    await paint(win);
    checkFit(doc, win, localFailures, `${width}/${textScale} initial fit`, measurement);
    iframe.style.width = width === 320 ? "390px" : "320px";
    doc.documentElement.style.fontSize = textScale === 100 ? "32px" : "16px";
    // Width, root font size, and the wrapped toolbar can notify on different
    // frames. Require convergence rather than assuming two paints suffice.
    const deadline = win.performance.now() + 400;
    let stable = 0;
    while (stable < 3 && win.performance.now() < deadline) {
      await paint(win);
      const scratch = [];
      checkFit(doc, win, scratch, "settling", {});
      stable = scratch.length === 0 ? stable + 1 : 0;
    }
    record(localFailures, stable === 3, `${width}/${textScale}: fit did not settle after resizing`);
    checkFit(doc, win, localFailures, `${width}/${textScale} live resize`, measurement);
    iframe.style.width = `${width}px`;
    doc.documentElement.style.fontSize = `${16 * textScale / 100}px`;
    await paint(win);
    await checkPanAndZoom(doc, win, localFailures, `${width}/${textScale}`, measurement);
    await checkHistoryReturn(doc, win, localFailures, `${width}/${textScale}`, measurement);
    measurement.route = new URL(win.location.href).search;
  } catch (error) {
    localFailures.push(`${width}/${textScale}: ${error?.stack || error}`);
  } finally {
    iframe.remove();
  }
  failures.push(...localFailures);
  cases.push({width, textScalePercent:textScale, outcome:localFailures.length ? "FAIL" : "PASS",
    failures:localFailures, measurement});
  output.textContent = JSON.stringify({outcome:"RUNNING", cases, failures}, null, 2);
}

for (const width of [320, 390]) {
  for (const textScale of [100, 200]) await runCase(width, textScale);
}

output.dataset.outcome = failures.length ? "FAIL" : "PASS";
output.className = failures.length ? "fail" : "pass";
output.textContent = JSON.stringify({outcome:output.dataset.outcome,
  source:"same-origin index.html, app.mjs, ui/branch-diagram.mjs, and ui/branch-zoom.mjs",
  viewports:[320, 390], textScalePercent:[100, 200],
  checks:["lower-right overlay and 44px button hit testing", "last row and selected card clear the controls",
    "toolbar remains fixed while the plot pans on both axes and zooms", "fit tracks font and viewport resizing",
    "fit restores every node without page overflow", "task details and browser Back preserve zoom and pan"],
  cases, failures}, null, 2);
