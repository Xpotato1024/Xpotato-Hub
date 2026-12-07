import { reviewTaskTitle, showReviewContext } from "./ui/review-context.mjs";
import { mountReviewLab } from "./simulation/ui/lab.mjs";
import { observeNavigation } from "./ui/navigation.mjs";
import { showGitHubReview } from "./ui/github-review.mjs";
import { mapLocation } from "./application/map-route.mjs";

export function openReviewPage(doc, search, fetchImpl, pathname) {
  const params = new URLSearchParams(search);
  if (params.has("source") && params.get("source") !== "demo") {
    let localTaskId;
    const [taskId, duplicate] = params.getAll("task");
    if (pathname === "/local-review/review.html" && params.size === 3 && params.get("source") === "github" &&
      params.has("pr") && duplicate === undefined && taskId && /^[a-z0-9][a-z0-9-]{1,79}$/.test(taskId)) {
      params.delete("task");
      localTaskId = taskId;
      const link = doc.createElement("a");
      link.href = "/project/" + mapLocation(taskId, "*", "overview", "task").slice(2);
      link.textContent = "タスク詳細に戻る";
      doc.getElementById("github-review").prepend(link);
    }
    return showGitHubReview(doc, params, fetchImpl, localTaskId);
  }
  doc.title = "模擬レビュー · Xpotato Hub";
  const target = showReviewContext(doc, search);
  doc.getElementById("review-fallback").hidden = Boolean(target);
  if (!target) return null;
  return mountReviewLab(doc.getElementById("review-lab"), {
    taskId: target.taskId, fixedTask: true, taskTitle: reviewTaskTitle(target),
  });
}

if (typeof document !== "undefined") {
  openReviewPage(document, window.location.search, undefined, window.location.pathname);
  observeNavigation(document, window);
}
