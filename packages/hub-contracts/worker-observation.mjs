import { performance } from 'node:perf_hooks';

const lifecycleEvents = new Set(['spawned', 'heartbeat', 'blocked', 'finished']);

function isNonblankString(value) {
  return typeof value === 'string' && value.trim().length > 0;
}

/**
 * Create an in-memory observer for one launch. The executor supplies launcher
 * metadata and the clock through trusted code. observe() accepts worker event
 * receipt data and stamps receipts with the bound launch and executor time.
 *
 * Time values are milliseconds from the observer's monotonic clock. The first
 * event must be spawned, and later events must have strictly increasing
 * positive safe integer sequences. Gaps are allowed. A heartbeat after
 * blocked reports activity again. Finished is terminal, including after the
 * stale interval elapses.
 */
export function createWorkerObservation(launch, {
  staleAfterMs,
  now = () => performance.now(),
}) {
  const { taskId, attemptId, runId, fence, reportedModel, reportedHost } = launch;
  const validFence = isNonblankString(fence) || (Number.isSafeInteger(fence) && fence >= 0);
  if (![taskId, attemptId, runId, reportedModel, reportedHost].every(isNonblankString)
      || !validFence) {
    throw new TypeError('Invalid trusted launch metadata');
  }
  if (!Number.isFinite(staleAfterMs) || staleAfterMs <= 0 || typeof now !== 'function') {
    throw new TypeError('Invalid observation clock or stale interval');
  }

  const stamp = { taskId, attemptId, runId, fence, reportedModel, reportedHost };
  let latest = null;
  let lastClockReading = 0;

  function readTime() {
    const time = now();
    if (!Number.isFinite(time) || time < lastClockReading) {
      throw new RangeError('Invalid observation clock reading');
    }
    lastClockReading = time;
    return time;
  }

  function observe(event) {
    if (event === null || typeof event !== 'object') return null;
    const { kind, seq, taskId: task, attemptId: attempt, runId: run, fence: eventFence } = event;
    if (latest?.kind === 'finished' || task !== taskId || attempt !== attemptId
        || run !== runId || eventFence !== fence
        || !lifecycleEvents.has(kind)
        || !Number.isSafeInteger(seq) || seq <= (latest?.seq ?? 0)
        || (kind === 'spawned') !== (latest === null)) {
      return null;
    }

    latest = Object.freeze({ ...stamp, kind, seq, observedAtMs: readTime() });
    return latest;
  }

  function read() {
    if (latest === null) return { status: 'pending', receipt: null };
    if (latest.kind === 'finished') return { status: 'finished', receipt: latest };
    const status = readTime() - latest.observedAtMs >= staleAfterMs ? 'stale' : latest.kind;
    return { status, receipt: latest };
  }

  return Object.freeze({ observe, read });
}
