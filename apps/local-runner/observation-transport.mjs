import { randomBytes } from 'node:crypto';
import { fail, fields, validId } from './protocol.mjs';

export const observationBodyLimit = 1024;
const socketLifetimeMs = 12000;
const requestsPerSocket = 12;
const bindingKeys = ['taskId', 'attemptId', 'runId', 'fence'];
const eventTypes = ['spawned', 'heartbeat', 'blocked', 'finished'];
const opaque = value => typeof value === 'string' && /^[a-f0-9]{32}$/u.test(value);

function refuse() { fail(403, 'Observation not authorized'); }

// Internal to the existing mTLS Runner server. No IPC transport, auth model,
// task mutation, new listener, or authority is created here. The opt-in host
// guard must call the continuation with the stable per-attempt receiver only for the currently
// authorized TLS Runner, task and fence. It may hold the source guard while the continuation runs.
export function createObservationChannel(withReceiver) {
  if (typeof withReceiver !== 'function') throw new TypeError('Observation receiver resolver required');
  const connections = new WeakMap();
  const generations = new WeakMap();
  return function observe(identity, socket, body) {
    const issue = body?.action === 'challenge';
    fields(body, ['action', ...bindingKeys, ...(issue ? [] : ['generation','challenge','kind','seq'])]);
    if (!(issue || body.action === 'receipt') ||
        typeof body.taskId !== 'string' || !/^[a-z0-9][a-z0-9-]{1,79}$/u.test(body.taskId) ||
        !validId(body.attemptId) || typeof body.runId !== 'string' || !/^[a-z0-9][a-z0-9_-]{0,79}$/u.test(body.runId) ||
        !Number.isSafeInteger(body.fence) || body.fence < 1 ||
        (!issue && (!opaque(body.generation) || !opaque(body.challenge) ||
          !eventTypes.includes(body.kind) || !Number.isSafeInteger(body.seq) || body.seq < 1))) {
      fail(400, 'Invalid observation');
    }
    const binding = Object.freeze(Object.fromEntries(bindingKeys.map(key => [key, body[key]])));
    const isCurrentConnection = () => {
      const state = connections.get(socket);
      return state !== undefined && generations.get(state.receiver) === state &&
        !socket.destroyed && !socket.readableEnded && !socket.writableEnded;
    };
    return withReceiver(identity, binding, receiver => {
      if (!receiver || socket.destroyed) return refuse();
      let state = connections.get(socket);
      if (state === undefined) {
        if (!issue || !receiver.bindConnection(socket)) return refuse();
        const timer = setTimeout(() => socket.destroy(), socketLifetimeMs);
        timer.unref();
        socket.once('close', () => clearTimeout(timer));
        state = { receiver, binding, generation: randomBytes(16).toString('hex'), requests: 0 };
        connections.set(socket, state);
        generations.set(receiver, state);
      }
      if (state.receiver !== receiver || generations.get(receiver) !== state ||
          !bindingKeys.every(key => state.binding[key] === binding[key]) || ++state.requests > requestsPerSocket) return refuse();

      if (issue) {
        const nonce = receiver.issueChallenge(socket);
        if (!opaque(nonce)) return refuse();
        return { generation: state.generation, challenge: nonce };
      }
      if (body.generation !== state.generation) return refuse();
      const event = { ...binding, kind: body.kind, seq: body.seq };
      return { accepted: receiver.receive(socket, body.challenge, event) !== null };
    }, isCurrentConnection);
  };
}
