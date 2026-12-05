import {bindBranchPinch} from "./branch-pinch.mjs";
import {fitScale, boundedScale, graphPoint, scrollCorrection} from "./branch-scale.mjs";

function fitIcon(doc) {
  const ns = "http://www.w3.org/2000/svg";
  const svg = doc.createElementNS(ns, "svg");
  svg.setAttribute("viewBox", "0 0 24 24");
  svg.setAttribute("aria-hidden", "true");
  svg.setAttribute("focusable", "false");
  svg.setAttribute("fill", "none");
  svg.setAttribute("stroke", "currentColor");
  svg.setAttribute("stroke-width", "2");
  svg.setAttribute("stroke-linejoin", "round");
  svg.setAttribute("stroke-linecap", "round");
  const path = doc.createElementNS(ns, "path");
  // Four corners around a small content rectangle.
  path.setAttribute("d", "M8 3H3v5 M16 3h5v5 M21 16v5h-5 M8 21H3v-5 M8 9h8v6H8z");
  svg.append(path);
  return svg;
}

export function createBranchZoom(plot, canvas) {
  const doc = plot.ownerDocument;
  const stage = doc.createElement("div");
  stage.className = "branch-stage";
  stage.append(canvas);
  plot.replaceChildren(stage);

  const controls = doc.createElement("div");
  controls.className = "branch-scale-controls";
  controls.setAttribute("role", "group");
  controls.setAttribute("aria-label", "図の表示倍率");
  function button(action, text, label, activate) {
    const control = doc.createElement("button");
    control.type = "button";
    control.dataset.zoom = action;
    control.textContent = text;
    control.setAttribute("aria-label", label);
    control.title = label;
    if (plot.id) control.setAttribute("aria-controls", plot.id);
    control.addEventListener("click", activate);
    controls.append(control);
    return control;
  }

  let scale = 1;
  let fitting = false;
  let fit = 1;
  let width = 0;
  let height = 0;
  let pinch = null;
  const out = button("out", "−", "図を縮小", () => zoomAtCenter(scale / 1.25));
  const reset = button("reset", "100%", "図を100%に戻す", () => zoomAtCenter(1));
  const enlarge = button("in", "＋", "図を拡大", () => zoomAtCenter(scale * 1.25));
  const fitButton = button("fit", "", "図を全体表示", () => restore({fitting:true}));
  fitButton.append(fitIcon(doc));

  // Keep the toolbar in the frame and the native scrollport dedicated to the graph.
  const frame = doc.createElement("div");
  frame.className = "branch-diagram-frame";
  plot.before(frame);
  frame.append(controls, plot);

  function visibleHeight() {
    const style = doc.defaultView.getComputedStyle(plot);
    return plot.clientHeight - parseFloat(style.paddingBottom);
  }

  function apply(next) {
    scale = boundedScale(next, fit);
    // The clipped stage gives native scrolling the transformed dimensions.
    // The grid and its routing coordinates stay at their intrinsic size.
    stage.style.width = width * scale + "px";
    stage.style.height = height * scale + "px";
    canvas.style.transform = `scale(${scale})`;
    const percent = Math.round(scale * 100);
    const label = percent ? percent + "%" : "1%未満";
    reset.textContent = label;
    reset.setAttribute("aria-label", `現在の倍率 ${label}。図を100%に戻す`);
    // Keep a focused control available when it hits a limit.
    out.setAttribute("aria-disabled", String(scale <= boundedScale(0, fit)));
    enlarge.setAttribute("aria-disabled", String(scale >= boundedScale(2, fit)));
    fitButton.setAttribute("aria-pressed", String(fitting));
  }

  function measure() {
    const rect = canvas.getBoundingClientRect();
    if (!(rect.width > 0 && rect.height > 0 && plot.clientWidth && plot.clientHeight)) return;
    width = rect.width / scale;
    height = rect.height / scale;
    // The stable inline gutter also clears classic horizontal scrollbars when zoomed.
    frame.style.setProperty("--branch-scrollbar", (plot.offsetWidth - plot.clientWidth) + "px");
    frame.style.setProperty("--branch-controls-height", Math.ceil(controls.getBoundingClientRect().height) + "px");
    const style = doc.defaultView.getComputedStyle(plot);
    const viewWidth = plot.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight);
    const viewHeight = visibleHeight() - parseFloat(style.paddingTop);
    // clientWidth/clientHeight round to whole pixels; leave room for fractional layout.
    fit = fitScale(width, height, viewWidth - 1, viewHeight - 1);
    apply(fitting ? fit : scale);
  }

  function zoomAt(next, anchor, midpoint) {
    fitting = false;
    apply(next);
    const delta = scrollCorrection(anchor, midpoint, canvas.getBoundingClientRect(), scale);
    plot.scrollLeft += delta.x;
    plot.scrollTop += delta.y;
  }

  function zoomAtCenter(next) {
    measure();
    if (boundedScale(next, fit) === scale && next !== 1) return;
    const rect = plot.getBoundingClientRect();
    const center = {x:rect.left + plot.clientLeft + plot.clientWidth / 2,
      y:rect.top + plot.clientTop + visibleHeight() / 2};
    zoomAt(next, graphPoint(center, canvas.getBoundingClientRect(), scale), center);
  }

  function restore(state) {
    fitting = state?.fitting === true;
    measure();
    apply(fitting ? fit : (state?.scale ?? 1));
    if (fitting) {
      plot.scrollLeft = 0;
      plot.scrollTop = 0;
    }
  }

  function revealNode(button) {
    const nodeRect = button.getBoundingClientRect();
    const plotRect = plot.getBoundingClientRect();
    const left = plotRect.left + plot.clientLeft;
    const top = plotRect.top + plot.clientTop;
    const right = left + plot.clientWidth;
    const height = visibleHeight();
    const bottom = top + height;
    if (nodeRect.width > plot.clientWidth || nodeRect.left < left) plot.scrollLeft += nodeRect.left - left;
    else if (nodeRect.right > right) plot.scrollLeft += nodeRect.right - right;
    if (nodeRect.height > height || nodeRect.top < top) plot.scrollTop += nodeRect.top - top;
    else if (nodeRect.bottom > bottom) plot.scrollTop += nodeRect.bottom - bottom;
  }

  const releasePinch = bindBranchPinch(plot, {
    start(midpoint) {
      measure();
      pinch = {scale, anchor:graphPoint(midpoint, canvas.getBoundingClientRect(), scale)};
    },
    move(ratio, midpoint) {
      if (pinch) zoomAt(pinch.scale * ratio, pinch.anchor, midpoint);
    },
    end() { pinch = null; },
  });

  function dispose() {
    releasePinch();
    stage.remove();
    frame.before(plot);
    frame.remove();
  }
  return {controls, measure, restore, revealNode, dispose, get scale() { return scale; }, snapshot:() => ({scale, fitting})};
}
