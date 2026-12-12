import { historyRequest } from '../../project-overview/domain/history.mjs';

// Only an omitted before starts a new traversal. Scope comes from the route.
export function taskHistoryRequest(projectId, taskId, rawBefore) {
  if (typeof taskId !== 'string') return null;
  try {
    if (rawBefore === undefined) return historyRequest({ projectId, taskId });
    const before = JSON.parse(rawBefore);
    if (!before || typeof before !== 'object' || Array.isArray(before) ||
        Object.keys(before).length !== 4 ||
        !['projectId', 'taskId', 'at', 'seq'].every(key => Object.hasOwn(before, key))) return null;
    return historyRequest({ projectId, taskId, before });
  } catch {
    return null;
  }
}
