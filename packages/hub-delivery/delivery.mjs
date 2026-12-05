const providers = Object.freeze(['codex', 'claude', 'gemini']);
const bindingFields = ['requestId', 'repoId', 'base', 'head', 'scope', 'sender', 'provider', 'idempotencyKey'];
const intentFields = [...bindingFields, 'request'];
const receiptFields = ['binding', 'runId', 'eventId', 'kind'];
const detailFields = Object.freeze({ accepted: [], applied: ['resultRef'], failed: ['failureCode'] });

function nonempty(value) {
  return typeof value === 'string' && value.trim().length > 0;
}

function hasFields(value, fields) {
  return value !== null && typeof value === 'object' && !Array.isArray(value) &&
    Object.keys(value).length === fields.length && fields.every((field) => Object.hasOwn(value, field));
}

function validBinding(binding) {
  return hasFields(binding, bindingFields) && bindingFields.every((field) => nonempty(binding[field])) &&
    binding.scope === 'AGENT' && providers.includes(binding.provider);
}

function sameFields(left, right, fields) {
  return fields.every((field) => left[field] === right[field]);
}

function copyFields(value, fields) {
  return Object.freeze(Object.fromEntries(fields.map((field) => [field, value[field]])));
}

// Keep the returned collection and replace a transitioned record before publishing its effect.
export function enqueue(records, input) {
  if (!hasFields(input, intentFields)) throw new TypeError('Invalid delivery intent');
  const { request, ...binding } = input;
  if (!validBinding(binding) || !nonempty(request)) throw new TypeError('Invalid delivery intent');

  const existing = records.find(({ intent }) => intent.requestId === binding.requestId ||
    sameFields(intent, binding, ['sender', 'provider', 'idempotencyKey']));
  if (existing) {
    const outcome = sameFields(existing.intent, input, intentFields) ? 'duplicate' : 'conflict';
    return { records, outcome };
  }

  const state = Object.freeze({
    intent: copyFields(input, intentFields),
    phase: 'queued',
    dispatchStarted: false,
    runId: null,
    receipts: Object.freeze([]),
  });
  return { records: Object.freeze([...records, state]), outcome: 'queued' };
}

function transition(state, changes, outcome) {
  return { state: Object.freeze({ ...state, ...changes }), outcome };
}

function receive(state, { principal, receipt }) {
  // The ingress supplies the principal separately from the message body.
  const { intent } = state;
  if (principal?.sender !== intent.sender || principal.provider !== intent.provider ||
      !receipt || !Object.hasOwn(detailFields, receipt.kind)) {
    return { state, outcome: 'rejected' };
  }
  const details = detailFields[receipt.kind];
  const fields = [...receiptFields, ...details];
  if (!hasFields(receipt, fields) || !validBinding(receipt.binding) ||
      ![receipt.runId, receipt.eventId, ...details.map((field) => receipt[field])].every(nonempty)) {
    return { state, outcome: 'rejected' };
  }

  const historical = state.receipts.find(({ eventId }) => eventId === receipt.eventId);
  if (historical) {
    const same = sameFields(historical.binding, receipt.binding, bindingFields) &&
      sameFields(historical, receipt, ['kind', 'runId', ...details]);
    return { state, outcome: same ? 'duplicate' : 'conflict' };
  }
  if (!state.dispatchStarted || !sameFields(intent, receipt.binding, bindingFields) ||
      (state.runId === null ? receipt.kind !== 'accepted' : receipt.runId !== state.runId)) {
    return { state, outcome: 'rejected' };
  }

  const stored = Object.freeze({ ...copyFields(receipt, fields), binding: copyFields(receipt.binding, bindingFields) });
  const receipts = Object.freeze([...state.receipts, stored]);
  if (state.phase === 'applied' || state.phase === 'failed' ||
      (receipt.kind === 'accepted' && state.runId !== null)) {
    return transition(state, { receipts }, 'stale');
  }
  return transition(state, { phase: receipt.kind, runId: receipt.runId, receipts }, receipt.kind);
}

export function reduceDelivery(state, action) {
  switch (action.type) {
    case 'dispatch': {
      if (state.phase !== 'queued' || state.dispatchStarted) return { state, outcome: 'blocked' };
      if (action.provider == null) return { state, outcome: 'port_unavailable' };
      if (action.provider !== state.intent.provider) return { state, outcome: 'rejected' };
      const effect = Object.freeze({ binding: copyFields(state.intent, bindingFields), request: state.intent.request });
      return { ...transition(state, { dispatchStarted: true }, 'dispatch_started'), effect };
    }
    case 'acceptance_timeout':
      if (state.phase === 'queued' && state.dispatchStarted) {
        return transition(state, { phase: 'reconciling' }, 'reconciling');
      }
      return { state, outcome: 'ignored' };
    case 'receipt_timeout':
      if (state.phase === 'accepted') return transition(state, { phase: 'reconciling' }, 'reconciling');
      return { state, outcome: 'ignored' };
    case 'status_unavailable':
      if (state.phase === 'reconciling') return transition(state, { phase: 'unknown' }, 'unknown');
      return { state, outcome: 'ignored' };
    case 'receipt':
      return receive(state, action);
    default:
      throw new TypeError('Unknown delivery action');
  }
}

// Local protocol adapters. All I/O and ingress authentication belong to the injected transport.
export function createLocalAdapters(transport) {
  if (typeof transport !== 'function') throw new TypeError('An injected transport is required');
  return Object.freeze(Object.fromEntries(providers.map((provider) => [provider, Object.freeze({
    provider,
    send(effect) {
      if (effect?.binding?.provider !== provider || !validBinding(effect.binding) || !nonempty(effect.request)) {
        throw new TypeError('Dispatch effect does not match the adapter');
      }
      return transport(effect);
    },
  })])));
}
