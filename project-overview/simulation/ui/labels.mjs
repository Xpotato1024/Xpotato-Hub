import { DEVICE, SIM } from "../fixtures.mjs";

// The excerpts are examples for reading the synthetic review, keyed by fixture identity.
export const exercises = new Map([
  [SIM.taskId, {
    key: "sim", name: "Sim", heading: "結果表の単位", prompt: "表を読んで、所要時間の単位が分かるか確認します。",
    field: "所要時間", values: ["12", "12 秒", "12 秒（3 回の平均）"],
    highlights: [
      "結果表で所要時間を確認できます。確認用の抜粋には単位の記載がありません。",
      "結果表の所要時間が秒単位だと分かるようになりました。",
      "所要時間が3回の測定の平均だと分かるようになりました。",
    ],
    note: "所要時間の列に単位「秒」を追記してください。", followup: "測定回数を注記に加えてください。",
  }],
  [DEVICE.taskId, {
    key: "device", name: "Device", heading: "観測条件の記載", prompt: "温度の記録から、測定した場所が分かるか確認します。",
    field: "温度", values: ["24 ℃", "24 ℃（室内）", "24 ℃（室内・午前）"],
    highlights: [
      "記録で温度を確認できます。確認用の抜粋には測定場所の記載がありません。",
      "温度を室内で測ったことが分かるようになりました。",
      "温度を室内で測った時間帯も分かるようになりました。",
    ],
    note: "温度を測定した場所を記載してください。", followup: "測定した時間帯を注記に加えてください。",
  }],
]);

export const sampleOwner = "xpotato-demo";

export function sameReviewTask(a, b) {
  return a?.taskId === b.taskId && a.repositoryId === b.repositoryId && a.prNumber === b.prNumber;
}

export function sameReviewTarget(a, b) {
  return Object.keys(b).every(key => a[key] === b[key]);
}

const reviewMilestones = {
  "mockReview.revisionAuthored": "修正が届きました",
  "hub.reviewRequested": "修正後のレビューを開始しました",
  "hub.reviewApproved": "承認しました",
  "hub.reviewApprovedAndMergePermitted": "承認し、模擬マージを許可しました",
  "mockWork.joined": "Codex と Claude の成果を Gemini に引き渡しました",
  "hub.mergeSimulated": "模擬マージが完了しました",
};

export function fixedReviewNotice(event) {
  if (event.type === "mockCI.reported") return `CI の結果を記録しました（${ciLabel[event.data.status]}）。`;
  if (event.type === "mockWork.outputPublished") return "成果を発行しました。";
  if (event.type === "clock.advanced") return "模擬時計を進めました。";
  return reviewMilestones[event.type] ?? "";
}

export function fixedReviewHistory(frame, target) {
  const entries = [];
  const feedbackById = new Map(frame.state.feedback.map(item => [item.id, item]));
  const recorded = [];
  for (const event of frame.events.slice(0, frame.cursor)) {
    const eventTarget = event.data.target;
    if (!sameReviewTask(eventTarget, target)) continue;
    if (event.type === "hub.feedbackRecorded") {
      const item = feedbackById.get(event.data.id);
      if (item && sameReviewTarget(item.target, eventTarget)) recorded.push(item);
    } else if (event.type === "hub.changesRequested") {
      const item = recorded.findLast(item => sameReviewTarget(item.target, eventTarget) &&
        (event.data.feedbackId === undefined || item.id === event.data.feedbackId));
      entries.push({ title: "修正を依頼しました", note: item?.text });
    } else if (Object.hasOwn(reviewMilestones, event.type)) {
      const note = event.type === "mockReview.revisionAuthored"
        ? exercises.get(eventTarget.taskId)?.highlights[eventTarget.revision]
        : undefined;
      entries.push({ title: reviewMilestones[event.type], note });
    }
  }
  return entries.reverse();
}

export const reviewLabel = {
  inReview: "レビュー中", changesRequested: "修正依頼済み", needsReview: "再確認待ち", approved: "模擬承認済み",
};
export const ciLabel = {
  pending: "待機", passed: "成功", failed: "失敗", stale: "期限切れ",
  unknown: "不明", notRequired: "CI なし", skipped: "スキップ",
};

const reasons = {
  STALE_TARGET: "表示した版が古くなりました。新版を開いてください。",
  REVIEW_REQUIRED: "この版でレビューを開始してください。",
  REVIEW_UNAVAILABLE: "再レビューの対象になる新版を待っています。",
  CI_UNHEALTHY: "この版の CI を再確認し、成功を記録してください。",
  CI_REQUIRED: "この版の CI の条件を満たす必要があります。",
  CI_ALREADY_OBSERVED: "この版の CI は観測済みです。",
  APPROVAL_REQUIRED: "この版の模擬承認が必要です。",
  PERMISSION_REQUIRED: "この版の有効な模擬許可が必要です。",
  JOIN_REQUIRED: "Codex と Claude の成果を Gemini に合流させてください。",
  OUTPUTS_REQUIRED: "両方の成果がそろうまで合流できません。",
  CHANGES_ALREADY_REQUESTED: "この版には修正を依頼済みです。",
  ALREADY_MERGED: "この課題は模擬マージ済みです。",
  READ_ONLY: "履歴を再生中です。末尾に戻ると操作できます。",
  INVALID_INPUT: "入力内容と表示中の対象を確認してください。",
  ALREADY_ACKNOWLEDGED: "この意見は模擬受領済みです。",
  INVALID_TIME: "模擬時計の上限に達しました。",
};
export const reason = code => reasons[code] ?? `操作を記録できませんでした（${code}）。`;

const eventNames = {
  "clock.advanced": "時計を進めた", "hub.feedbackRecorded": "意見をローカルに記録",
  "mockTransport.acknowledged": "意見の模擬受領", "hub.changesRequested": "修正を依頼",
  "mockReview.revisionAuthored": "新版を作成", "hub.reviewRequested": "再レビュー開始",
  "hub.reviewApproved": "模擬承認", "mockCI.reported": "CI 観測",
  "hub.reviewApprovedAndMergePermitted": "模擬承認と模擬マージ許可を記録",
  "mockRuns.observed": "作業を観測", "mockWork.outputPublished": "成果を提出",
  "mockWork.joined": "成果が合流", "mockPolicy.mergeGranted": "模擬許可を発行",
  "hub.mergeSimulated": "模擬マージ", "sim.denied": "操作を保留",
};
const runLabel = { running: "作業中", ended: "終了", missing: "観測途絶" };
export function describeEvent(event, feedback) {
  const data = event.data;
  const target = data.target ?? feedback.find(item => item.id === data.feedbackId)?.target;
  const parts = [];
  if (target) parts.push(`${exercises.get(target.taskId).name} r${target.revision}`);
  parts.push(eventNames[event.type]);
  if (data.head) parts.push(`→ r${target.revision + 1}`);
  if (data.agent) parts.push(data.agent);
  if (data.status) parts.push(ciLabel[data.status] ?? runLabel[data.status]);
  if (data.code) parts.push(reason(data.code));
  return parts.join(" · ");
}
