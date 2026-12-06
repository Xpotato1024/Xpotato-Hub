import { fail } from './protocol.mjs';

export const SCHEDULE_TICK_MS = 1000;
export const SCHEDULE_BATCH_SIZE = 32;
export const SCHEDULE_GRACE_MS = 30_000;

export function parseScheduleTiming(firstUtc, intervalSeconds) {
  if (typeof firstUtc !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/u.test(firstUtc)) {
    fail(400, 'Expected first due time in UTC (YYYY-MM-DDTHH:mm:ss[.sss]Z)');
  }
  const firstDueMs = Date.parse(firstUtc);
  const canonical = firstUtc.length === 20 ? firstUtc.replace('Z', '.000Z') : firstUtc;
  if (!Number.isSafeInteger(firstDueMs) || new Date(firstDueMs).toISOString() !== canonical) {
    fail(400, 'Invalid first due time');
  }
  if (typeof intervalSeconds !== 'string' || !/^[1-9]\d{1,4}$/u.test(intervalSeconds)
    || Number(intervalSeconds) < 60 || Number(intervalSeconds) > 86400) {
    fail(400, 'Expected an interval from 60 to 86400 whole seconds');
  }
  return { firstDueMs, intervalMs: Number(intervalSeconds) * 1000 };
}

// The caller supplies a due cursor and a single clock reading for the tick.
export function planScheduleOccurrence(firstDueMs, intervalMs, now) {
  const earlierSkipped = Math.floor((now - firstDueMs) / intervalMs);
  const dueMs = firstDueMs + earlierSkipped * intervalMs;
  const latestStartMs = dueMs + SCHEDULE_GRACE_MS;
  return { dueMs, earlierSkipped, nextDueMs: dueMs + intervalMs, latestStartMs, late: now > latestStartMs };
}
