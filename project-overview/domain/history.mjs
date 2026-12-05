export const HISTORY_PAGE_SIZE = 20;
export const HISTORY_MAX_TASKS = 8;
export const FIRST_VISIT_MS = 7 * 24 * 60 * 60 * 1000;

const positive = value => Number.isSafeInteger(value) && value > 0;
const timestamp = value => Number.isSafeInteger(value) && value >= 0 && value <= 8.64e15;
const text = (value, max) => typeof value === "string" && !!value.trim() && value.length <= max;
const identity = value => text(value, 160);
const kinds = new Set(["change", "handoff", "approval", "review", "dependency"]);

// 'at' is publication time. A later append at the same time has a larger seq.
export function compareHistoryKeys(a, b) {
  return a.at - b.at || a.seq - b.seq;
}

export function historyCursor({projectId, taskId = null}, {at, seq}) {
  return {projectId, taskId, at, seq};
}

export function historyRequest({projectId, taskId = null, from = 0, since = null, before = null}) {
  if (!identity(projectId) || projectId === "*" || (taskId !== null && !identity(taskId)) || !timestamp(from)) {
    throw new TypeError("Invalid history scope or time window");
  }
  for (const cursor of [since, before]) {
    if (cursor !== null && (!cursor || cursor.projectId !== projectId || cursor.taskId !== taskId ||
        !timestamp(cursor.at) || !positive(cursor.seq))) throw new TypeError("Invalid history cursor");
  }
  return {projectId, taskId, from, since, before};
}

export function normalizeHistoryEvent({projectId, seq, at, kind, title, taskIds, target}) {
  if (!identity(projectId) || projectId === "*" || !positive(seq) || !timestamp(at) ||
      !kinds.has(kind) || !text(title, 1024) || !Array.isArray(taskIds) || !taskIds.every(identity)) {
    throw new TypeError("Invalid history event");
  }
  const ids = [...new Set(taskIds)].sort();
  if (ids.length > HISTORY_MAX_TASKS) throw new TypeError("Too many associated tasks");
  const event = {projectId, seq, at, kind, title, taskIds:ids};
  if (kind === "approval" || target != null) {
    if (!target || !ids.includes(target.taskId) || !identity(target.repositoryId) ||
        !positive(target.prNumber) || !positive(target.revision) || !identity(target.head) || !identity(target.base)) {
      throw new TypeError("Invalid event revision");
    }
    const {taskId, repositoryId, prNumber, head, base, revision} = target;
    event.target = {taskId, repositoryId, prNumber, head, base, revision};
  }
  return event;
}

// Both adapters seek in the requested index and supply at most one lookahead.
export function historyPage(request, rows) {
  if (rows.length > HISTORY_PAGE_SIZE + 1) throw new RangeError("Unbounded history read");
  const events = rows.slice(0, HISTORY_PAGE_SIZE);
  const hasMore = rows.length > events.length;
  return {events, hasMore, next:hasMore ? historyCursor(request, events.at(-1)) : null};
}
