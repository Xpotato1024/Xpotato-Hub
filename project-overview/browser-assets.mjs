export const browserAssets = new Map([
  ["/index.html", ["index.html", "text/html; charset=utf-8"]],
  ["/styles.css", ["styles.css", "text/css; charset=utf-8"]],
  ["/app.mjs", ["app.mjs", "text/javascript; charset=utf-8"]],
  ["/views.mjs", ["views.mjs", "text/javascript; charset=utf-8"]],
  ["/demo.mjs", ["demo.mjs", "text/javascript; charset=utf-8"]],
  ["/model.mjs", ["model.mjs", "text/javascript; charset=utf-8"]],
  ["/review.html", ["review.html", "text/html; charset=utf-8"]],
  ["/work.html", ["work.html", "text/html; charset=utf-8"]],
  ["/ui/work.css", ["ui/work.css", "text/css; charset=utf-8"]],
  ["/simulation/ui/lab.css", ["simulation/ui/lab.css", "text/css; charset=utf-8"]],
  ["/ui/progress.css", ["ui/progress.css", "text/css; charset=utf-8"]],
  ["/ui/hub-header.css", ["ui/hub-header.css", "text/css; charset=utf-8"]],
  ["/ui/branch.css", ["ui/branch.css", "text/css; charset=utf-8"]],
  ["/ui/github-review.css", ["ui/github-review.css", "text/css; charset=utf-8"]],
  ...[
    "domain/activity.mjs", "domain/graph.mjs", "adapters/synthetic.mjs",
    "domain/ci-evidence.mjs", "adapters/synthetic-ci.mjs",
    "domain/project-origin.mjs", "domain/registered-result.mjs", "ui/project-label.mjs",
    "domain/history.mjs", "application/history.mjs", "ui/history.mjs", "adapters/history-demo.mjs",
    "application/progress.mjs", "application/task-scope.mjs", "application/filters.mjs", "application/demo-catalog.mjs", "ui/task-label.mjs", "application/map-route.mjs", "application/project-selection.mjs",
    "application/review-route.mjs", "application/ui-source.mjs", "simulation/fixtures.mjs",
    "ui/views.mjs", "ui/graph.mjs", "ui/panel.mjs", "ui/review-context.mjs", "ui/agent-checkpoints.mjs", "ui/task-progress.mjs", "ui/live-progress-ci.mjs",
    "ui/navigation.mjs", "ui/project-filter.mjs",
    "ui/branch-layout.mjs", "ui/branch-diagram.mjs",
    "ui/branch-zoom.mjs", "ui/branch-pinch.mjs", "ui/branch-scale.mjs",
    "review.mjs", "ui/github-review.mjs", "domain/github-review.mjs",
    "work.mjs", "application/work.mjs",
    "simulation/application.mjs", "simulation/domain.mjs", "simulation/session.mjs",
    "simulation/ui/lab.mjs", "simulation/ui/labels.mjs",
  ].map(module => ["/" + module, [module, "text/javascript; charset=utf-8"]]),
]);

// Use the same exact paths for localhost and the read-only proxy.
export function projectAsset(target) {
  if (!target.startsWith("/project/")) return undefined;
  const relativeTarget = target.slice("/project".length);
  const pathname = relativeTarget.split("?", 1)[0];
  const asset = browserAssets.get(pathname === "/" ? "/index.html" : pathname);
  if (asset && (asset[0].endsWith(".html") || relativeTarget === pathname)) return asset;
}
