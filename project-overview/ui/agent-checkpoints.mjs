import { esc } from "./project-label.mjs";

const states = {done: "完了", current: "現在", pending: "未完了"};

function intervalAfter(point, next, run) {
  if (point.state !== "done") return {kind: "upcoming"};
  if (next.state === "done") return {kind: "reached"};
  if (next.state !== "current" || run?.status !== "active" || run.freshness !== "fresh") {
    return {kind: "upcoming"};
  }

  // Optional measurement of this interval. A reached endpoint requires state "done".
  const percent = next.progressPercent;
  if (Number.isFinite(percent) && percent >= 0 && percent < 100) return {kind: "measured", percent};
  return {kind: next.started === true ? "underway" : "upcoming"};
}

function connector({kind, percent}) {
  const measuredFill = kind === "measured" ? ' style="--checkpoint-fill:' + percent + '%"' : '';
  return '<span class="agent-checkpoint-line" aria-hidden="true" data-interval="' + kind + '"' + measuredFill + '></span>';
}

export function agentCheckpointsHTML(checkpoints, run, {compact = false} = {}) {
  if (!Array.isArray(checkpoints) || !checkpoints.length || !Array.from(checkpoints).every(point =>
    typeof point?.label === "string" && point.label.trim() &&
    typeof point.state === "string" && Object.hasOwn(states, point.state)) ||
    checkpoints.filter(point => point.state === "current").length > 1) {
    return compact ? '' : '<div class="agent-progress"><p>進捗未記録</p></div>';
  }

  const intervals = checkpoints.slice(1).map((next, index) => intervalAfter(checkpoints[index], next, run));
  const steps = checkpoints.map((point, index) => {
    const inbound = intervals[index - 1];
    const underway = inbound?.kind === "underway" || inbound?.kind === "measured";
    const status = inbound?.kind === "measured" ? '現在、進行中（区間の計測値 ' + inbound.percent + '%）' :
      underway ? '現在、進行中' : states[point.state];
    const current = point.state === "current" ? ' aria-current="step"' : '';
    const tag = compact ? 'span' : 'li';
    return '<' + tag + ' data-step-state="' + point.state + '"' + (compact ? '' : current) + (underway ? ' data-underway' : '') + '>' +
      (intervals[index] ? connector(intervals[index]) : '') +
      '<span class="agent-checkpoint-dot" aria-hidden="true"></span>' +
      (compact ? '' : '<span class="agent-checkpoint-label">' + esc(point.label) + '</span>' +
      '<span class="sr-only"> ' + status + '</span>') + '</' + tag + '>';
  }).join("");
  if (compact) return '<span class="agent-progress" aria-hidden="true"><span class="agent-checkpoints">' + steps + '</span></span>';
  return '<div class="agent-progress"><ol class="agent-checkpoints" role="list" aria-label="チェックポイント">' + steps + '</ol></div>';
}
