import { reviewTaskTitle, showReviewContext } from "./ui/review-context.mjs";
import { mountReviewLab } from "./simulation/ui/lab.mjs";
import { observeNavigation } from "./ui/navigation.mjs";
import { showGitHubReview } from "./ui/github-review.mjs";

export function openReviewPage(doc, search, fetchImpl) {
  const params = new URLSearchParams(search);
  if (params.has("source")) return showGitHubReview(doc, params, fetchImpl);
  doc.title = "模擬レビュー · Xpotato Hub";
  const target = showReviewContext(doc, search);
  doc.getElementById("review-fallback").hidden = Boolean(target);
  if (!target) return null;
  return mountReviewLab(doc.getElementById("review-lab"), {
    taskId: target.taskId, fixedTask: true, taskTitle: reviewTaskTitle(target),
  });
}

if (typeof document !== "undefined") {
  openReviewPage(document, window.location.search);
  observeNavigation(document, window);
}
