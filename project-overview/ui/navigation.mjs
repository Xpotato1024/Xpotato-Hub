// CSS owns the sticky position. Keep native fragment and focus scrolling in
// sync with the actual border box, including wrapped labels and the safe area.
export function observeNavigation(doc, win, selector = ".hub-nav") {
  if (!win.ResizeObserver) return;
  const nav = doc.querySelector(selector);
  const root = doc.documentElement;
  const measure = () => root.style.setProperty("--hub-nav-height", nav.getBoundingClientRect().height + "px");
  measure();
  const observer = new win.ResizeObserver(measure);
  observer.observe(nav, {box:"border-box"});

  // A browser can regard an item immediately behind the bar as already
  // visible during keyboard traversal. Move only the document by the overlap.
  function revealFocus({target}) {
    if (!target.closest("main") || !target.matches(":focus-visible")) return;
    const bar = nav.getBoundingClientRect();
    const box = target.getBoundingClientRect();
    if (bar.top <= 1 && box.bottom > 0 && box.top < bar.bottom + 5) {
      win.scrollBy(0, Math.floor(box.top - bar.bottom - 5));
    }
  }
  doc.addEventListener("focusin", revealFocus);
  return () => {
    doc.removeEventListener("focusin", revealFocus);
    observer.disconnect();
    root.style.removeProperty("--hub-nav-height");
  };
}
