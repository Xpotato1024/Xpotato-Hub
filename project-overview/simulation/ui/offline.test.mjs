import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { registerHooks } from "node:module";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { renderPage } from "./build-page.mjs";
import { clickAction, createHost } from "./fake-dom.mjs";

test("offline review page is deterministic and self-contained", async () => {
  const first = await renderPage();
  const second = await renderPage();
  const checkedIn = await readFile(fileURLToPath(new URL("./index.html", import.meta.url)), "utf8");

  assert.ok(first === second, "generation must be deterministic");
  assert.ok(first === checkedIn, "checked-in standalone page must match its generator");
  assert.match(first, /<html lang="ja">/);
  assert.match(first, /<meta name="viewport" content="width=device-width, initial-scale=1">/);
  assert.match(first, /<title>レビュー状態の確認 \| 合成レビューラボ<\/title>/);
  assert.match(first, /connect-src 'none'/);
  assert.match(first, /<link rel="icon" href="data:image\/svg\+xml,/);
  assert.match(first, /<style>[\s\S]*?--color-accent: #583ca4/);
  assert.match(first, /<main id="review-lab"/);
  assert.match(first, /"@offline\/ui\/lab\.mjs":"data:text\/javascript;base64,/);
  assert.match(first, /mountReviewLab\(document\.querySelector\("#review-lab"\)\)/);
  assert.match(first, /<body class="lab-page">/);
  assert.doesNotMatch(first, /<(?:script|link)\b[^>]*\bsrc\s*=\s*["']https?:/i);
  assert.doesNotMatch(first, /<(?:script|link)\b[^>]*\bhref\s*=\s*["']https?:/i);
  assert.doesNotMatch(first, /<script\b[^>]*\bsrc\s*=/i);

  // Execute the actual modules in the delivered import map, including their rewritten imports.
  const { imports } = JSON.parse(checkedIn.match(/<script type="importmap">(.+?)<\/script>/s)[1]);
  const hooks = registerHooks({
    resolve(name, context, nextResolve) {
      assert.ok(Object.hasOwn(imports, name), `unexpected standalone dependency: ${name}`);
      assert.match(imports[name], /^data:text\/javascript;base64,/);
      return nextResolve(imports[name], context);
    },
  });
  try {
    const { mountReviewLab } = await import("@offline/ui/lab.mjs");
    const { host } = createHost();
    const lab = mountReviewLab(host);
    clickAction(host, "choose-sim");
    clickAction(host, "send");
    assert.match(host.textContent, /送信直後 · 未達/);
    lab.unmount();
  } finally {
    hooks.deregister();
  }
});
