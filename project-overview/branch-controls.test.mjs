import assert from "node:assert/strict";
import test from "node:test";
import {FakeDocument, FakeElement} from "./simulation/ui/fake-dom.mjs";
import {createBranchZoom} from "./ui/branch-zoom.mjs";

class DiagramElement extends FakeElement {
  before(item) {
    item.remove();
    const parent = this.parentNode;
    parent.children.splice(parent.children.indexOf(this), 0, item);
    item.parentNode = parent;
  }
}

test("zoom controls wrap the original scroll region and restore its place on disposal", () => {
  const doc = new FakeDocument();
  doc.createElement = name => new DiagramElement(doc, name);
  doc.createElementNS = (namespaceURI, name) => Object.assign(doc.createElement(name), {namespaceURI});
  const host = doc.createElement("section");
  const guide = doc.createElement("p");
  const plot = doc.createElement("div");
  const selection = doc.createElement("h2");
  plot.id = "branch-plot";
  host.append(guide, plot, selection);

  for (let mount = 0; mount < 2; mount++) {
    const canvas = doc.createElement("div");
    const zoom = createBranchZoom(plot, canvas);
    const frame = plot.parentNode;
    const [controls] = frame.children;
    assert.deepEqual(host.children, [guide, frame, selection]);
    assert.deepEqual(frame.children, [controls, plot]);
    assert.equal(plot.contains(canvas), true);
    assert.deepEqual(controls.children.map(control => control.dataset.zoom), ["out", "reset", "in", "fit"]);
    for (const control of controls.children) {
      assert.equal(control.tagName, "BUTTON");
      assert.equal(control.type, "button");
      assert.equal(control.attributes.get("aria-controls"), plot.id);
    }
    const fit = controls.children.at(-1);
    assert.equal(fit.textContent, "");
    assert.equal(fit.attributes.get("aria-label"), "図を全体表示");
    assert.equal(fit.title, "図を全体表示");
    const [icon] = fit.children;
    assert.equal(icon.namespaceURI, "http://www.w3.org/2000/svg");
    assert.equal(icon.attributes.get("aria-hidden"), "true");
    assert.equal(icon.attributes.get("stroke"), "currentColor");
    zoom.dispose();
    assert.deepEqual(host.children, [guide, plot, selection]);
    assert.deepEqual(plot.children, []);
  }
});
