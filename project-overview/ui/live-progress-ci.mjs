import {esc} from "./project-label.mjs";

export const liveCIStates = Object.freeze({
  unavailable:"取得不可", pending:"CI実行中", "required-pending":"必須CI待ち",
  skipped:"スキップ", cancelled:"中止", failed:"失敗", passed:"成功", "not-required":"必須CIなし",
  refreshing:"確認中", idle:"未確認", stale:"要更新",
});
const faces = Object.freeze({
  unavailable:'<circle cx="8" cy="8" r="6"/><path d="m6 6 4 4m0-4-4 4"/>',
  pending:'<path d="M8 2a6 6 0 1 1-6 6"/>',
  "required-pending":'<circle cx="8" cy="8" r="6"/><path d="M8 5v3l2 1"/>',
  stale:'<circle cx="8" cy="8" r="6" stroke-dasharray="2 2"/><path d="M8 5v3l2 1"/>',
  skipped:'<path d="m3 4 6 4-6 4zm8 0v8"/>',
  cancelled:'<circle cx="8" cy="8" r="6"/><path d="m5 11 6-6"/>',
  failed:'<circle cx="8" cy="8" r="6"/><path d="M8 5v3m0 2v1"/>',
  passed:'<circle cx="8" cy="8" r="6"/><path d="m5 8 2 2 4-4"/>',
  "not-required":'<circle cx="8" cy="8" r="6"/><path d="M5 8h6"/>',
  refreshing:'<path d="M8 2a6 6 0 1 1-6 6"/>',
  idle:'<circle cx="8" cy="8" r="6" stroke-dasharray="2 2"/>',
});
const timeOfDay = new Intl.DateTimeFormat("ja-JP", {hour:"2-digit", minute:"2-digit", hourCycle:"h23"});

export function liveProgressCIHTML(task, item) {
  const raw = item?.loading ? "refreshing" : item?.value?.state ?? "idle";
  const state = typeof raw === "string" && Object.hasOwn(faces, raw) ? raw : "unavailable";
  const pr = item?.value?.pr;
  const observedAt = item?.value?.observedAt;
  const {completed, total} = item?.value?.progress ?? {};
  const hasProgress = ["required-pending", "passed", "failed", "pending", "skipped", "cancelled"].includes(state) &&
    Number.isSafeInteger(completed) && Number.isSafeInteger(total) && total > 0 && completed >= 0 && completed <= total;
  const checked = Number.isSafeInteger(observedAt) && observedAt >= 0 && observedAt <= 8.64e15 ? new Date(observedAt) : null;
  const svg = '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' + faces[state] + '</svg>';
  const refresh = '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M13 5a5.5 5.5 0 1 0 .2 5M13 2v3.5H9.5"/></svg>';
  return '<article class="history-row live-ci-row"><h3>' + esc(task.title) +
    (Number.isSafeInteger(pr) && pr > 0 ? ' <small>PR #' + pr + '</small>' : '') +
    '</h3><div class="live-ci-footer"><span role="status" class="live-ci-state" data-ci-state="' + state +
    '">' + svg + liveCIStates[state] + '</span>' +
    (hasProgress ? '<span class="live-ci-count" aria-label="必須CI ' + total + '件中 ' +
      completed + '件通過">' + completed + '/' + total + '</span>' : '') +
    (checked ? '<time class="live-ci-time" datetime="' + checked.toISOString() + '" aria-label="最終確認 ' +
      timeOfDay.format(checked) + '">' + timeOfDay.format(checked) + '</time>' : '') +
    '<button type="button" class="hub-control live-ci-refresh" data-progress-ci="' + esc(task.id) +
    '" data-focus-key="live-ci-refresh-' + esc(task.id) + '" aria-label="CIを確認"' +
    (item?.loading ? ' aria-disabled="true"' : '') + '>' + refresh + '</button></div></article>';
}
