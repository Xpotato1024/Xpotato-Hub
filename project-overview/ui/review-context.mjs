import { demoFrame, repositories, tasks } from "../demo.mjs";
import { readTask } from "../application/progress.mjs";
import { reviewEntry } from "../application/review-route.mjs";

export function showReviewContext(doc, search) {
  const frame = demoFrame(0);
  const entry = reviewEntry(new URLSearchParams(search), tasks, task => readTask(frame, task).review);
  const repository = id => repositories.find(repo => repo.id === id)?.name;
  const origin = entry.source && readTask(frame, entry.source).review;
  const originLabel = origin ? repository(origin.repositoryId) + " " + origin.pr : "";
  const back = doc.getElementById("back-to-map");
  const params = new URLSearchParams(search);
  const view = params.get("view");
  const overview = view === "overview" || (view === "progress" && params.get("mode") === "branch");
  const originView = overview ? "概要" : view === "relations" ? "依存関係" : "進捗一覧";
  const linkId = overview ? "branch-review" : view === "relations" ? "selected-review" : "preview-review";
  back.href = entry.source ? entry.back + "#" + linkId : entry.back;
  back.textContent = originLabel ? originLabel + " の" + originView + "へ戻る" : "概要へ戻る";
  const context = doc.getElementById("review-context");
  if (entry.target) {
    const pr = repository(entry.target.repositoryId) + " #" + entry.target.prNumber;
    context.textContent = (entry.example ? "独立した公開サンプル「" : "選択した PR の公開サンプル「") +
      pr + "」。レビューは専用の模擬時計で進みます。マップの観測には反映されません。";
  } else {
    if (entry.route) context.textContent = originLabel + " 用の模擬レビューは未登録です。";
    else if (originLabel) context.textContent = originLabel + " のマップ選択とレビューリンクの指定が一致しません。";
    else context.textContent = "レビュー対象の公開サンプルが指定されていません。";
    const link = doc.getElementById("sample-link");
    link.href = entry.sampleHref;
    link.hidden = false;
  }
  return entry.target;
}
