// Assets used only by the standalone fixture server and synthetic browser checks.
export const fixtureBrowserAssets = new Map([
  ["/simulation/ui/lab.css", ["simulation/ui/lab.css", "text/css; charset=utf-8"]],
  ...[
    "adapters/ui-fixture.mjs", "demo.mjs", "adapters/synthetic.mjs",
    "adapters/synthetic-ci.mjs", "adapters/history-demo.mjs",
    "application/demo-catalog.mjs", "application/review-route.mjs",
    "ui/review-context.mjs", "simulation/fixtures.mjs",
    "simulation/application.mjs", "simulation/domain.mjs", "simulation/session.mjs",
    "simulation/ui/lab.mjs", "simulation/ui/labels.mjs",
  ].map(module => ["/" + module, [module, "text/javascript; charset=utf-8"]]),
]);
