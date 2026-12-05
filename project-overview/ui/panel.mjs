export function htmlIfChanged(el, html) {
  if (el.lastMarkup === html) return;
  el.innerHTML = html;
  el.lastMarkup = html;
}

// Keep a reader's disclosure, keyboard position and scroll position across observations.
export function updatePanel(el, html) {
  if (el.lastMarkup === html) return;
  const open = new Set(Array.from(el.querySelectorAll("details[open]"), item => item.dataset.detailKey));
  const active = el.ownerDocument.activeElement;
  const replacingFocus = active !== el && el.contains(active);
  const focusKey = replacingFocus ? active.dataset.focusKey : null;
  const scrollTop = el.scrollTop;
  htmlIfChanged(el, html);
  for (const item of el.querySelectorAll("details[data-detail-key]")) {
    if (open.has(item.dataset.detailKey)) item.open = true;
  }
  if (replacingFocus) {
    const target = focusKey && Array.from(el.querySelectorAll("[data-focus-key]")).find(item => item.dataset.focusKey === focusKey);
    (target || el).focus({preventScroll:true});
  }
  el.scrollTop = scrollTop;
}
