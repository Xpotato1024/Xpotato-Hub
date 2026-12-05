/** A deliberately small DOM surface for the review-lab interaction tests. */
export class FakeDocument {
  constructor() {
    this.activeElement = null;
  }

  createElement(tagName) {
    return new FakeElement(this, tagName);
  }
}

export class FakeElement {
  constructor(ownerDocument, tagName = "div") {
    this.ownerDocument = ownerDocument;
    this.tagName = String(tagName).toUpperCase();
    this.parentNode = null;
    this.children = [];
    this.dataset = {};
    this.attributes = new Map();
    this.className = "";
    this.hidden = false;
    this.disabled = false;
    this.open = false;
    this.type = "";
    this.value = "";
    this._textContent = "";
    this._listeners = new Map();
    this.onclick = null;
  }

  get isConnected() {
    let node = this;
    while (node.parentNode) node = node.parentNode;
    return node._isRoot === true;
  }

  get firstElementChild() {
    return this.children[0] ?? null;
  }

  get textContent() {
    return this._textContent + this.children.map(child => child.textContent).join("");
  }

  set textContent(value) {
    this.replaceChildren();
    this._textContent = String(value ?? "");
  }

  append(...items) {
    for (const item of items) {
      if (item.parentNode) item.remove();
      item.parentNode = this;
      this.children.push(item);
    }
  }

  replaceChildren(...items) {
    for (const child of this.children) child.parentNode = null;
    this.children = [];
    this._textContent = "";
    this.append(...items);
  }

  remove() {
    if (!this.parentNode) return;
    const siblings = this.parentNode.children;
    const index = siblings.indexOf(this);
    if (index !== -1) siblings.splice(index, 1);
    this.parentNode = null;
  }

  contains(candidate) {
    return candidate === this || this.children.some(child => child.contains(candidate));
  }

  setAttribute(name, value) {
    this.attributes.set(name, String(value));
    if (name === "disabled") this.disabled = true;
    if (name === "type") this.type = String(value);
    if (name.startsWith("data-")) {
      const key = name.slice(5).replace(/-([a-z])/g, (_, letter) => letter.toUpperCase());
      this.dataset[key] = String(value);
    }
  }

  removeAttribute(name) {
    this.attributes.delete(name);
    if (name === "disabled") this.disabled = false;
  }

  addEventListener(type, listener) {
    if (!this._listeners.has(type)) this._listeners.set(type, new Set());
    this._listeners.get(type).add(listener);
  }

  removeEventListener(type, listener) {
    this._listeners.get(type)?.delete(listener);
  }

  dispatchEvent(event) {
    const current = this;
    Object.defineProperties(event, {
      target: { configurable: true, value: this },
      currentTarget: { configurable: true, get: () => current },
    });
    let node = this;
    while (node) {
      Object.defineProperty(event, "currentTarget", { configurable: true, value: node });
      node._listeners.get(event.type)?.forEach(listener => listener.call(node, event));
      if (node === this && event.type === "click" && typeof this.onclick === "function") {
        this.onclick.call(this, event);
      }
      if (!event.bubbles || event.cancelBubble) break;
      node = node.parentNode;
    }
    return !event.defaultPrevented;
  }

  click() {
    if (this.disabled || !this.isConnected) return;
    const event = new Event("click", { bubbles: true, cancelable: true });
    this.dispatchEvent(event);
  }

  focus() {
    this.ownerDocument.activeElement = this;
  }

  setSelectionRange(start, end, direction) {
    this.selectionStart = start;
    this.selectionEnd = end;
    this.selectionDirection = direction;
  }

  closest(selector) {
    const match = /^\[data-([a-z-]+)\]$/.exec(selector);
    if (!match) return null;
    const key = match[1].replace(/-([a-z])/g, (_, letter) => letter.toUpperCase());
    let node = this;
    while (node) {
      if (Object.hasOwn(node.dataset, key)) return node;
      node = node.parentNode;
    }
    return null;
  }
}

export function createHost() {
  const doc = new FakeDocument();
  const host = doc.createElement("div");
  host._isRoot = true;
  return { doc, host };
}

export function descendants(root) {
  return root.children.flatMap(child => [child, ...descendants(child)]);
}

function isVisible(element) {
  let node = element;
  while (node.parentNode) {
    if (node.hidden) return false;
    const parent = node.parentNode;
    if (parent.tagName === "DETAILS" && !parent.open && node.tagName !== "SUMMARY") return false;
    node = node.parentNode;
  }
  return !node.hidden;
}

export function findAction(root, action) {
  return descendants(root).find(element => element.dataset.action === action && isVisible(element)) ?? null;
}

export function findAnyAction(root, action) {
  return descendants(root).find(element => element.dataset.action === action) ?? null;
}

export function findField(root, field) {
  return descendants(root).find(element => element.dataset.field === field && isVisible(element)) ?? null;
}

export function findTag(root, tagName) {
  const expected = String(tagName).toUpperCase();
  return descendants(root).filter(element => element.tagName === expected && isVisible(element));
}

export function findAncestorTag(element, tagName) {
  const expected = String(tagName).toUpperCase();
  let node = element?.parentNode ?? null;
  while (node) {
    if (node.tagName === expected) return node;
    node = node.parentNode;
  }
  return null;
}

export function assertActionButtons(root) {
  for (const element of descendants(root)) {
    if (element.dataset.action === undefined) continue;
    if (element.tagName !== "BUTTON" ||
        (element.type !== "button" && element.attributes.get("type") !== "button")) {
      throw new TypeError(`Action ${element.dataset.action} must be a button with type=button`);
    }
  }
}

export function clickAction(root, action) {
  const button = findAction(root, action);
  if (!button) throw new Error(`Missing visible action: ${action}`);
  assertButton(button, action);
  button.click();
  return button;
}

function assertButton(button, action) {
  if (button.tagName !== "BUTTON") throw new TypeError(`Action ${action} is not a button`);
  if (button.type !== "button" && button.attributes.get("type") !== "button") {
    throw new TypeError(`Action ${action} is missing type=button`);
  }
}
