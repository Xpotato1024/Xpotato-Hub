import { setTimeout } from 'node:timers/promises';

const MIN_POLL_MS = 1000;
const MAX_IDLE_MS = 10000;
const MAX_WORKSPACE_WAIT_MS = 10000;
const FIRST_ERROR_MS = 2000;
const MAX_ERROR_MS = 30000;

export async function watchRunner(step, {
  signal = new AbortController().signal,
  sleep = (delay) => setTimeout(delay, undefined, { signal }),
  report = () => {},
  pollCodexLogin,
} = {}) {
  let idleDelay = MIN_POLL_MS;
  let workspaceDelay = MIN_POLL_MS;
  let errorDelay = FIRST_ERROR_MS;
  while (!signal.aborted) {
    let delay;
    try {
      const outcome = await step();
      if (outcome.state === 'start-uncertain' || outcome.state === 'stopped') return outcome;
      const waiting = outcome.state === 'waiting-for-workspace-capacity';
      delay = waiting ? workspaceDelay : outcome.state === 'idle' ? idleDelay : MIN_POLL_MS;
      workspaceDelay = waiting ? Math.min(workspaceDelay * 2, MAX_WORKSPACE_WAIT_MS) : MIN_POLL_MS;
      idleDelay = outcome.state === 'idle' ? Math.min(idleDelay * 2, MAX_IDLE_MS) : MIN_POLL_MS;
      errorDelay = FIRST_ERROR_MS;
      if (outcome.state !== 'idle' || outcome.replayed) report(waiting ? { ...outcome, delayMs: delay } : outcome);
      if (outcome.state === 'idle' && !signal.aborted) await pollCodexLogin?.();
    } catch (error) {
      if (error.startUncertain) return { state: 'start-uncertain', workId: error.startUncertain };
      if (error.status >= 400 && error.status < 500 && ![408, 429].includes(error.status)) throw error;
      if (signal.aborted) break;
      delay = errorDelay;
      errorDelay = Math.min(errorDelay * 2, MAX_ERROR_MS);
      idleDelay = MIN_POLL_MS;
      report({ state: 'retrying', delayMs: delay });
    }
    if (signal.aborted) break;
    try {
      await sleep(delay);
    } catch (error) {
      if (!signal.aborted || error.name !== 'AbortError') throw error;
    }
  }
  return { state: 'stopped' };
}
