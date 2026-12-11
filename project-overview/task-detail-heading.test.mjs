import assert from "node:assert/strict";
import {readFile} from "node:fs/promises";
import test from "node:test";

test("タスク詳細の見出しと ID は独立した文字サイズで折り返せる", async () => {
  const css = await readFile(new URL("./ui/hub-header.css", import.meta.url), "utf8");
  const rule = selector => {
    const start = css.indexOf(selector + " {");
    assert.notEqual(start, -1, selector);
    return css.slice(start + selector.length + 2, css.indexOf("}", start));
  };
  const heading = rule("#task-breadcrumb:not([hidden]) + .page-title #page-name");
  const id = rule("#task-breadcrumb:not([hidden]) + .page-title #task-code");
  const badge = rule(".hub-task-id");
  assert.match(heading, /font-size:\s*1\.375rem\s*;/);
  assert.match(heading, /min-width:\s*0\s*;/);
  assert.match(id, /font-size:\s*\.8rem\s*;/);
  assert.match(id, /letter-spacing:\s*normal\s*;/);
  assert.match(badge, /max-inline-size:\s*100%\s*;/);
  assert.match(badge, /overflow-wrap:\s*anywhere\s*;/);
  assert.doesNotMatch(id + badge, /(?:white-space:\s*nowrap|overflow:\s*hidden)/);
});
