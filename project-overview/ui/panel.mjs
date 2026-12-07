export function htmlIfChanged(el, html) {
  if (el.lastMarkup === html) return;
  el.innerHTML = html;
  el.lastMarkup = html;
}

function key(node) {
  if (node.nodeType !== 1) return undefined;
  const {detailKey, focusKey} = node.dataset;
  // A run's disclosure carries its identity even when the run moves in the list.
  const childKey = node.matches(".agent-entry, .run-detail")
    ? node.querySelector(":scope > details[data-detail-key]")?.dataset.detailKey : undefined;
  const historyKey = node.matches(".history-row")
    ? node.querySelector(".history-current > details[data-detail-key]")?.dataset.detailKey ?? node.dataset.taskId
    : undefined;
  return detailKey ?? focusKey ?? childKey ?? historyKey;
}

function syncNode(node, incoming, active) {
  if (node.isEqualNode(incoming)) return;
  if (node.nodeType !== 1) {
    node.nodeValue = incoming.nodeValue;
    return;
  }
  const keepsOpen = node.localName === "details";
  for (const {name} of Array.from(node.attributes)) {
    if (!(keepsOpen && name === "open") && !incoming.hasAttribute(name)) node.removeAttribute(name);
  }
  for (const {name, value} of incoming.attributes) {
    if (!(keepsOpen && name === "open") && node.getAttribute(name) !== value) node.setAttribute(name, value);
  }
  syncChildren(node, incoming, active);
}

function syncChildren(parent, incoming, active) {
  const previous = Array.from(parent.childNodes);
  const keyed = new Map();
  const unkeyed = [];
  for (const node of previous) {
    const id = key(node);
    if (id) keyed.set(id, node);
    else unkeyed.push(node);
  }
  let index = 0;
  const ordered = Array.from(incoming.childNodes, next => {
    const id = key(next);
    const old = id ? keyed.get(id) : unkeyed[index++];
    if (old?.nodeName !== next.nodeName) return next;
    if (id) keyed.delete(id);
    syncNode(old, next, active);
    return old;
  });
  const retained = new Set(ordered);
  for (const node of previous) if (!retained.has(node)) node.remove();

  // Keep the focused subtree attached on engines where moving it would blur it.
  // Insert its preceding siblings backwards, then its following siblings forwards.
  const fixed = ordered.findIndex(node => active && node.contains(active));
  let cursor = ordered[fixed];
  for (let i = fixed - 1; i >= 0; i--) {
    const node = ordered[i];
    if (node.parentNode !== parent || node.nextSibling !== cursor) parent.insertBefore(node, cursor);
    cursor = node;
  }
  cursor = fixed < 0 ? parent.firstChild : ordered[fixed].nextSibling;
  for (const node of ordered.slice(fixed + 1)) {
    if (node === cursor) cursor = cursor.nextSibling;
    else parent.insertBefore(node, cursor);
  }
}

function viewportAnchor(panel, active, top, bottom) {
  if (active && active !== panel) {
    const rect = active.getBoundingClientRect();
    if (rect.top >= top && rect.bottom <= bottom) return {node:active, top:rect.top};
  }
  let anchor;
  for (const node of panel.querySelectorAll("[data-detail-key], [data-focus-key], h3, h4, dt, dd, li, p")) {
    const rect = node.getBoundingClientRect();
    if (rect.height && rect.bottom > top && rect.top < bottom &&
        (!anchor || Math.abs(rect.top - top) < Math.abs(anchor.top - top))) {
      anchor = {node, top:rect.top};
    }
  }
  return anchor;
}

// Reconcile observations in place so native disclosures and focus survive a tick.
export function updatePanel(el, html) {
  if (el.lastMarkup === html) return;
  if (!el.isConnected || el.lastMarkup === undefined) {
    htmlIfChanged(el, html);
    return;
  }
  const doc = el.ownerDocument;
  const win = doc.defaultView;
  const active = el.contains(doc.activeElement) ? doc.activeElement : null;
  const y = win.scrollY;
  const scrollTop = el.scrollTop;
  const viewport = win.visualViewport;
  const top = viewport?.offsetTop ?? 0;
  const bottom = top + (viewport?.height ?? win.innerHeight);
  const panelTop = el.getBoundingClientRect().top;
  const anchor = (y || scrollTop) && viewportAnchor(el, active, Math.max(top, panelTop), bottom);
  const template = doc.createElement("template");
  template.innerHTML = html;
  syncChildren(el, template.content, active);
  el.lastMarkup = html;

  if (el.scrollTop !== scrollTop) el.scrollTop = scrollTop;
  const visible = anchor && el.contains(anchor.node) && anchor.node.getClientRects().length;
  const delta = visible ? anchor.node.getBoundingClientRect().top - anchor.top : y - win.scrollY;
  if (Math.abs(delta) > 1) win.scrollBy({top:delta, behavior:"instant"});
}
