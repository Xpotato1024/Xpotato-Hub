import assert from "node:assert/strict";
import test from "node:test";
import {readFileSync} from "node:fs";
import {FakeDocument, FakeElement} from "./simulation/ui/fake-dom.mjs";
import {createBranchZoom} from "./ui/branch-zoom.mjs";

class DiagramElement extends FakeElement {
  style = {setProperty(name, value) { this[name] = value; }};

  before(item) {
    item.remove();
    const parent = this.parentNode;
    parent.children.splice(parent.children.indexOf(this), 0, item);
    item.parentNode = parent;
  }
}

function diagramFixture() {
  const doc = new FakeDocument();
  doc.createElement = name => new DiagramElement(doc, name);
  doc.createElementNS = (namespaceURI, name) => Object.assign(doc.createElement(name), {namespaceURI});
  const host = doc.createElement("section");
  host._isRoot = true;
  const guide = doc.createElement("p");
  const plot = doc.createElement("div");
  const selection = doc.createElement("h2");
  plot.id = "branch-plot";
  host.append(guide, plot, selection);
  return {doc, host, guide, plot, selection};
}

test("zoom controls wrap the original scroll region and restore its place on disposal", () => {
  const {doc, host, guide, plot, selection} = diagramFixture();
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

function measuredDiagram() {
  const {doc, plot} = diagramFixture();
  const canvas = doc.createElement("div");
  const zoom = createBranchZoom(plot, canvas);
  const frame = plot.parentNode;
  const graph = {width:600, height:900};
  Object.assign(plot, {clientWidth:300, clientHeight:400, clientLeft:0, clientTop:0,
    offsetWidth:315, scrollLeft:0, scrollTop:0});
  plot.getBoundingClientRect = () => ({left:0, top:0});
  canvas.getBoundingClientRect = () => ({left:-plot.scrollLeft, top:-plot.scrollTop,
    width:graph.width * zoom.scale, height:graph.height * zoom.scale});
  const surface = {height:52};
  zoom.controls.getBoundingClientRect = () => surface;
  // Simulate the scrollport's resolved padding, including both 6px clearances.
  doc.defaultView = {getComputedStyle:() => ({
    paddingLeft:"5px", paddingRight:"5px", paddingTop:"5px",
    paddingBottom:(12 + parseFloat(frame.style["--branch-scrollbar"]) +
      parseFloat(frame.style["--branch-controls-height"])) + "px",
  })};
  const [out, reset, enlarge, fit] = zoom.controls.children;
  return {zoom, graph, surface, plot, out, reset, enlarge, fit};
}

test("fit follows the limiting axis after the controls wrap and the viewport resizes", () => {
  const {zoom, graph, surface, plot, fit} = measuredDiagram();
  plot.scrollTop = plot.scrollLeft = 60;
  fit.click();
  assert.ok(Math.abs(900 * zoom.scale - 315) < 0.001);
  assert.equal(plot.scrollTop, 0);
  assert.equal(plot.scrollLeft, 0);

  surface.height = 101.5;
  zoom.measure();
  assert.ok(Math.abs(900 * zoom.scale - 265) < 0.001);
  graph.width = 1200;
  plot.clientWidth = 250;
  plot.offsetWidth = 265;
  zoom.measure();
  assert.ok(Math.abs(1200 * zoom.scale - 239) < 0.001);
  zoom.measure();
  assert.ok(Math.abs(1200 * zoom.scale - 239) < 0.001);
  assert.equal(zoom.snapshot().fitting, true);
  zoom.dispose();
});

test("revealing a selected card clears a wrapped toolbar and aligns an oversized card at its start", () => {
  const {zoom, surface, plot} = measuredDiagram();
  surface.height = 102;
  zoom.measure();
  const bounds = {left:250, right:350, width:100, top:290, bottom:370, height:80};
  const card = {getBoundingClientRect:() => bounds};
  zoom.revealNode(card);
  assert.equal(plot.scrollLeft, 50);
  assert.equal(plot.scrollTop, 99);
  Object.assign(bounds, {left:200, right:300, top:191, bottom:271});
  zoom.revealNode(card);
  assert.equal(plot.scrollTop, 99);
  Object.assign(bounds, {top:10, height:350, bottom:360});
  zoom.revealNode(card);
  assert.equal(plot.scrollTop, 109);
  zoom.dispose();
});

test("rapid clicks zoom twice around the clear viewport and keep the active control focused", () => {
  const {zoom, plot, out, reset, enlarge} = measuredDiagram();
  enlarge.focus();
  enlarge.click();
  enlarge.click();
  assert.equal(zoom.scale, 1.5625);
  assert.equal(plot.scrollTop, (zoom.scale - 1) * 321 / 2);
  assert.equal(enlarge.ownerDocument.activeElement, enlarge);
  assert.match(reset.textContent, /^156%$/);
  out.click();
  out.click();
  assert.equal(zoom.scale, 1);
  assert.equal(plot.scrollTop, 0);
  enlarge.click();
  reset.click();
  assert.deepEqual(zoom.snapshot(), {scale:1, fitting:false});
  assert.equal(reset.textContent, "100%");
  zoom.dispose();
});

test("the corner group wraps at the frame edge and only its zoom buttons claim rapid taps", () => {
  const css = readFileSync(new URL("./ui/branch.css", import.meta.url), "utf8");
  const rule = selector => css.split(selector + " {")[1].split("}")[0];
  assert.match(rule(".branch-diagram-frame"), /position:\s*relative/);
  const controls = rule(".branch-scale-controls");
  for (const declaration of ["position: absolute", "inset-inline-end:", "inset-block-end:",
    "inline-size: max-content", "max-inline-size:", "flex-wrap: wrap"]) assert.ok(controls.includes(declaration));
  const button = rule(".branch-scale-controls button");
  assert.match(button, /min-inline-size:\s*44px/);
  assert.match(button, /min-block-size:\s*44px/);
  assert.deepEqual([...css.matchAll(/([^{}]+)\{\s*touch-action:\s*none;/g)].map(m => m[1].trim()),
    [".branch-scale-controls > button[data-zoom]"]);
  const plot = rule("#branch-plot, .branch-plot");
  assert.match(plot, /touch-action:\s*pan-x pan-y/);
  assert.match(plot, /padding-block-end:\s*var\(--branch-controls-space\)/);
  assert.match(plot, /scroll-padding-block-end:\s*var\(--branch-controls-space\)/);
});
