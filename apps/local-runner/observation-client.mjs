import { randomUUID } from 'node:crypto';
import { Agent } from 'node:https';
import { runnerRequest } from './transport.mjs';
import { validId } from './protocol.mjs';

const nonce = value => typeof value === 'string' && /^[a-f0-9]{32}$/u.test(value);
const kindFor = Object.freeze({ spawned: 'spawned', heartbeat: 'heartbeat', exited: 'finished' });
const MAX_RECEIPTS_PER_CONNECTION = 5; // below the existing channel's 12-request cap

// Private opt-in composition for a prebound, authorized slot. Uses the same
// pinned Runner HTTPS transport and its existing observation action only.
export function createRunnerObservationClient(config, binding) {
  const { taskId, workId, attemptId, runId, fence, startedAt } = binding ?? {};
  if (!config?.ca || !config?.cert || !config?.key || ![workId, attemptId].every(validId) ||
      typeof taskId !== 'string' || !/^[a-z0-9][a-z0-9-]{1,79}$/u.test(taskId) ||
      typeof runId !== 'string' || !/^[a-z0-9][a-z0-9_-]{0,79}$/u.test(runId) ||
      !Number.isSafeInteger(fence) || fence < 1 || !Number.isSafeInteger(startedAt) || startedAt < 1) throw new TypeError('A prebound authenticated Runner observation slot is required');
  const slot = Object.freeze({ taskId, attemptId, runId, fence });
  let connection, selected, seq = 0, closed = false;
  function drop(current) {
    current?.agent.destroy();
    if (current !== connection) return;
    connection = undefined;
    selected = undefined;
  }
  async function prepare(current) {
    selected = undefined;
    try {
      const value = await runnerRequest(config, 'observation', { action: 'challenge', ...slot }, current.agent);
      if (connection !== current || closed || !value || Object.keys(value).length !== 2 ||
          !nonce(value.generation) || !nonce(value.challenge) ||
          (current.generation && current.generation !== value.generation)) throw new Error('Observation challenge unavailable');
      current.generation = value.generation;
      selected = { challenge: value.challenge, view: Object.freeze({
        id: randomUUID(), issuedAtMs: Date.now(), connectionId: value.generation,
      }) };
      return true;
    } catch (error) { drop(current); throw error; }
  }
  async function connect() {
    if (closed) return false;
    drop(connection);
    connection = { agent: new Agent({ keepAlive: true, maxSockets: 1, maxCachedSessions: 0 }), receipts: 0 };
    return prepare(connection);
  }
  async function observeProviderProcess(event, signal, sampled) {
    const source = selected, on = connection, kind = kindFor[event?.phase];
    if (closed || !on || !source || !sampled || source.view.id !== sampled.id ||
        source.view.issuedAtMs !== sampled.issuedAtMs || source.view.connectionId !== sampled.connectionId ||
        !Object.hasOwn(kindFor, event?.phase) || !kind || event.workId !== workId || event.attemptId !== slot.attemptId ||
        !Number.isSafeInteger(event.processId) || event.processId < 1 || !Number.isSafeInteger(event.leaseStartedAt) ||
        event.leaseStartedAt !== startedAt || !Number.isSafeInteger(event.observedAt) || event.observedAt <= source.view.issuedAtMs ||
        signal?.aborted) throw new Error('No fresh sample for this observation challenge');
    selected = undefined; // consume before network; no repeat or retry of this sample
    const abort = () => drop(on);
    signal?.addEventListener('abort', abort, { once: true });
    try {
      const ack = await runnerRequest(config, 'observation', { action: 'receipt', ...slot,
        generation: on.generation, challenge: source.challenge, kind, seq: ++seq }, on.agent);
      if (closed || connection !== on || ack?.accepted !== true) throw new Error('Observation receipt rejected');
      if (kind === 'finished') { drop(on); return; }
      if (++on.receipts >= MAX_RECEIPTS_PER_CONNECTION) await connect();
      else await prepare(on);
    } catch (error) {
      if (connection === on) drop(on);
      throw error;
    } finally {
      signal?.removeEventListener('abort', abort);
    }
  }
  return Object.freeze({
    connect,
    readProviderObservationEpoch: () => selected?.view ?? null,
    observeProviderProcess,
    close() { closed = true; drop(connection); },
  });
}
