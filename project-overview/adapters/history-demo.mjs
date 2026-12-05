import {
  HISTORY_PAGE_SIZE,
  compareHistoryKeys,
  historyPage,
  historyRequest,
  normalizeHistoryEvent,
} from "../domain/history.mjs";
import { DEVICE, SIM } from "../simulation/fixtures.mjs";
import { projects, tasks } from "./synthetic.mjs";

const DEMO_START = Date.parse("2026-12-05T09:00:00+09:00");
const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;
const HUB_RECENT_COUNT = 48;
const HUB_OLDER_COUNT = 12;
const VIEWER_EVENT_COUNT = 24;
const HUB_EVENT_COUNT = HUB_RECENT_COUNT + HUB_OLDER_COUNT;
const PAGE_LOOKAHEAD = HISTORY_PAGE_SIZE + 1;

const projectIds = new Set(projects.map(project => project.id));
const taskIdsByProject = new Map(projects.map(project => [
  project.id,
  new Set(tasks.filter(task => task.projectId === project.id).map(task => task.id)),
]));

const HUB_EVENTS = [
  {
    kind: "change",
    title: "進行パネルの表示文言と履歴導線を整理し、タスク詳細から変更・引き渡し・レビュー結果を追跡できるように調整",
  },
  { kind: "review", title: "進捗パネルの空状態と長いタスク名の折り返しを確認" },
  { kind: "dependency", title: "HUB-021 の完了条件を進捗パネルの表示に反映" },
  { kind: "handoff", title: "進行表示の変更をレビュー担当へ引き渡し" },
  { kind: "change", title: "タスク詳細から変更履歴を開く導線を追加" },
  { kind: "review", title: "レビュー指摘を反映し、表示と履歴の対応を再確認" },
  { kind: "dependency", title: "HUB-025 の表示調整に必要な前提を記録" },
  { kind: "change", title: "履歴一覧に引き渡しと依存関係の記録を追加" },
  { kind: "handoff", title: "確認済みの進行パネル差分を次の担当へ共有" },
  { kind: "review", title: "タスクごとの履歴範囲と空結果の表示を確認" },
];

const VIEWER_EVENTS = [
  {
    taskId: SIM.taskId,
    kind: "approval",
    title: "演習履歴: Sim #122 の固定 r1 対象に対する承認結果",
    target: SIM,
    relatedTaskIds: ["task:viewer:paper:pr:126"],
  },
  {
    taskId: DEVICE.taskId,
    kind: "change",
    title: "Device #122 の実行記録と再現手順を整理",
  },
  {
    taskId: SIM.taskId,
    kind: "review",
    title: "Sim #122 の Codex と Claude の記録を照合",
  },
  {
    taskId: "task:viewer:paper:pr:126",
    kind: "dependency",
    title: "Paper #126 の測定条件を Sim #122 の結果へ関連付け",
    relatedTaskIds: [SIM.taskId],
  },
  {
    taskId: "VIEW-012",
    kind: "handoff",
    title: "Record Viewer の再生確認を次の担当へ引き渡し",
  },
  {
    taskId: DEVICE.taskId,
    kind: "approval",
    title: "演習履歴: Device #122 の固定 r1 対象に対する承認結果",
    target: DEVICE,
  },
  {
    taskId: "task:viewer:paper:pr:126",
    kind: "review",
    title: "Paper #126 の測定条件と参照先を確認",
  },
  {
    taskId: "VIEW-012",
    kind: "change",
    title: "Record Viewer の再生位置表示を調整",
  },
  {
    taskId: SIM.taskId,
    kind: "dependency",
    title: "Sim #122 の固定対象を Paper #126 の前提として記録",
    relatedTaskIds: ["task:viewer:paper:pr:126"],
  },
  {
    taskId: DEVICE.taskId,
    kind: "handoff",
    title: "Device #122 の再現手順をレビュー担当へ共有",
  },
  {
    taskId: SIM.taskId,
    kind: "change",
    title: "Sim #122 の演習結果を確認しやすい順に整理",
  },
  {
    taskId: "task:viewer:paper:pr:126",
    kind: "dependency",
    title: "Paper #126 に必要な再生条件を記録",
  },
  {
    taskId: DEVICE.taskId,
    kind: "review",
    title: "Device #122 の別リポジトリ記録を確認",
  },
  {
    taskId: "VIEW-012",
    kind: "review",
    title: "Record Viewer の再生結果と表示時刻を確認",
  },
  {
    taskId: SIM.taskId,
    kind: "handoff",
    title: "Sim #122 の検証記録をレビュー担当へ共有",
  },
  {
    taskId: "task:viewer:paper:pr:126",
    kind: "change",
    title: "Paper #126 の測定メモに対象 revision を追記",
  },
  {
    taskId: DEVICE.taskId,
    kind: "dependency",
    title: "Device #122 の確認項目と再生手順を対応付け",
  },
  {
    taskId: SIM.taskId,
    kind: "review",
    title: "Sim #122 の r1 対象を固定した記録を再確認",
  },
  {
    taskId: "VIEW-012",
    kind: "change",
    title: "再生位置と履歴項目の対応を整備",
  },
  {
    taskId: "task:viewer:paper:pr:126",
    kind: "handoff",
    title: "Paper #126 の測定メモを担当者へ引き渡し",
  },
  {
    taskId: SIM.taskId,
    kind: "dependency",
    title: "Sim #122 の演習記録から参照する項目を選定",
  },
  {
    taskId: DEVICE.taskId,
    kind: "change",
    title: "Device #122 の記録を再現用に並べ替え",
  },
  {
    taskId: "VIEW-012",
    kind: "handoff",
    title: "Record Viewer の操作メモを次の担当へ共有",
  },
  {
    taskId: "task:viewer:paper:pr:126",
    kind: "review",
    title: "Paper #126 の参照先と検証条件を照合",
  },
];

const HUB_TASK_RULES = new Map([
  ["HUB-021", { start: 0, stride: 4 }],
  ["HUB-024", { start: 0, stride: 1 }],
  ["HUB-025", { start: 0, stride: 6 }],
  ["HUB-026", { start: 0, stride: 9 }],
  ["HUB-027", { start: 0, stride: 13 }],
  ["HUB-028", null],
]);

const VIEWER_TASK_ORDINALS = new Map();
for (const [ordinal, descriptor] of VIEWER_EVENTS.entries()) {
  for (const taskId of [descriptor.taskId, ...(descriptor.relatedTaskIds ?? [])]) {
    if (!VIEWER_TASK_ORDINALS.has(taskId)) VIEWER_TASK_ORDINALS.set(taskId, []);
    VIEWER_TASK_ORDINALS.get(taskId).push(ordinal);
  }
}
for (const [taskId, ordinals] of VIEWER_TASK_ORDINALS) {
  VIEWER_TASK_ORDINALS.set(taskId, Object.freeze(ordinals));
}

function hubAt(index) {
  if (index < HUB_RECENT_COUNT) {
    // Keep a stable equal-time pair across the first/second page boundary.
    const slot = index === 20 ? 19 : index > 20 ? index - 1 : index;
    return DEMO_START - slot * 2 * HOUR;
  }
  return DEMO_START - (10 + (index - HUB_RECENT_COUNT) * 2) * DAY;
}

function hubTaskIds(index) {
  const related = ["HUB-024"];
  if (index % 4 === 0) related.push("HUB-021");
  if (index % 6 === 0) related.push("HUB-025");
  if (index % 9 === 0) related.push("HUB-026");
  if (index % 13 === 0) related.push("HUB-027");
  return related;
}

function viewerAt(index) {
  if (index < 16) return DEMO_START - index * 6 * HOUR;
  return DEMO_START - (10 + (index - 16) * 2) * DAY;
}

function eventAt(projectId, index) {
  if (projectId === "hub") {
    const descriptor = HUB_EVENTS[index % HUB_EVENTS.length];
    return normalizeHistoryEvent({
      projectId,
      seq: 1000 - index,
      at: hubAt(index),
      kind: descriptor.kind,
      title: descriptor.title,
      taskIds: hubTaskIds(index),
    });
  }

  const descriptor = VIEWER_EVENTS[index];
  const target = descriptor.target;
  const event = normalizeHistoryEvent({
    projectId,
    seq: 500 - index,
    at: viewerAt(index),
    kind: descriptor.kind,
    title: descriptor.title,
    taskIds: [descriptor.taskId, ...(descriptor.relatedTaskIds ?? [])],
    ...(target ? { target } : {}),
  });
  if (event?.target && !Object.isFrozen(event.target)) Object.freeze(event.target);
  return event;
}

function countFor(projectId) {
  return projectId === "hub" ? HUB_EVENT_COUNT : VIEWER_EVENT_COUNT;
}

function ordinalPlan(projectId, taskId) {
  if (projectId === "hub" && taskId) {
    const rule = HUB_TASK_RULES.get(taskId);
    if (!rule) return { length: 0, indexAt: () => -1 };
    const length = Math.ceil((HUB_EVENT_COUNT - rule.start) / rule.stride);
    return { length, indexAt: ordinal => rule.start + ordinal * rule.stride };
  }
  if (projectId === "viewer" && taskId) {
    const ordinals = VIEWER_TASK_ORDINALS.get(taskId) ?? [];
    return { length: ordinals.length, indexAt: ordinal => ordinals[ordinal] };
  }
  const length = countFor(projectId);
  return { length, indexAt: ordinal => ordinal };
}

function keyAt(projectId, index) {
  return {
    at: projectId === "hub" ? hubAt(index) : viewerAt(index),
    seq: projectId === "hub" ? 1000 - index : 500 - index,
  };
}

function firstOrdinalBefore(plan, projectId, cursor) {
  if (cursor === null) return 0;
  let low = 0;
  let high = plan.length;
  while (low < high) {
    const middle = low + Math.floor((high - low) / 2);
    const index = plan.indexAt(middle);
    if (compareHistoryKeys(keyAt(projectId, index), cursor) < 0) high = middle;
    else low = middle + 1;
  }
  return low;
}

function firstOrdinalNotAfter(plan, projectId, cursor) {
  if (cursor === null) return plan.length;
  let low = 0;
  let high = plan.length;
  while (low < high) {
    const middle = low + Math.floor((high - low) / 2);
    const index = plan.indexAt(middle);
    if (compareHistoryKeys(keyAt(projectId, index), cursor) > 0) low = middle + 1;
    else high = middle;
  }
  return low;
}

/** Read one deterministic, bounded page from the browser-only synthetic history. */
export function readDemoHistory(input) {
  if (!input || !projectIds.has(input.projectId)) {
    throw new TypeError("history requires a supported projectId");
  }
  const allowedTaskIds = taskIdsByProject.get(input.projectId);
  if (input.taskId !== null && input.taskId !== undefined && !allowedTaskIds.has(input.taskId)) {
    throw new TypeError("history taskId must belong to the selected project");
  }

  const request = historyRequest(input);
  const plan = ordinalPlan(request.projectId, request.taskId);
  const end = firstOrdinalNotAfter(plan, request.projectId, request.since);
  const rows = [];
  let ordinal = firstOrdinalBefore(plan, request.projectId, request.before);

  while (ordinal < end && rows.length < PAGE_LOOKAHEAD) {
    const index = plan.indexAt(ordinal);
    ordinal += 1;
    const event = eventAt(request.projectId, index);
    if (!event) continue;
    if (event.at < request.from) break;
    rows.push(event);
  }

  return historyPage(request, rows);
}
