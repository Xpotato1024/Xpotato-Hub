import {bindBranchPinch} from "./branch-pinch.mjs";
import {fitScale, boundedScale, graphPoint, scrollCorrection} from "./branch-scale.mjs";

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
  const fitButton = button("fit", "全体表示", "図を全体表示", () => restore({fitting:true}));
  plot.before(controls);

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
    const style = doc.defaultView.getComputedStyle(plot);
    const viewWidth = plot.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight);
    const viewHeight = plot.clientHeight - parseFloat(style.paddingTop) - parseFloat(style.paddingBottom);
    fit = fitScale(width, height, viewWidth, viewHeight);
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
      y:rect.top + plot.clientTop + plot.clientHeight / 2};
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
    controls.remove();
    stage.remove();
  }
  return {measure, restore, dispose, get scale() { return scale; }, snapshot:() => ({scale, fitting})};
}
