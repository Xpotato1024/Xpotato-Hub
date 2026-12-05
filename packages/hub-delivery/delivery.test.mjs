import assert from 'node:assert/strict';
import test from 'node:test';
import { createLocalAdapters, enqueue, reduceDelivery } from './delivery.mjs';

const intent = Object.freeze({
  requestId: 'synthetic-request', repoId: 'synthetic-repo', base: 'base', head: 'head',
  scope: 'AGENT', sender: 'fixture-sender', provider: 'codex', idempotencyKey: 'synthetic-key',
  request: 'opaque synthetic work',
});

// Synthetic transport and in-memory coordinator. The fixture principal is pinned independently.
function fixture(provider = 'codex') {
  const input = { ...intent, provider };
  const principal = Object.freeze({ sender: 'fixture-sender', provider });
  let records = enqueue([], input).records;
  let calls = 0;
  const adapters = createLocalAdapters(({ binding }) => {
    calls += 1;
    return {
      principal,
      receipt: { binding, runId: `synthetic-run/${provider}`, eventId: 'accepted-1', kind: 'accepted' },
    };
  });
  return {
    get state() { return records[0]; },
    get calls() { return calls; },
    adapters,
    act(action) {
      const result = reduceDelivery(records[0], action);
      records = Object.freeze([result.state]);
      return result;
    },
    receive(message) { return this.act({ type: 'receipt', ...message }); },
  };
}

function terminal(message, kind) {
  const details = kind === 'applied' ? { resultRef: 'synthetic-result' } : { failureCode: 'synthetic-failure' };
  return { ...message, receipt: { ...message.receipt, kind, eventId: kind, ...details } };
}

for (const provider of ['codex', 'claude', 'gemini']) {
  test(`${provider} uses the same synthetic delivery protocol`, async () => {
    const run = fixture(provider);
    const port = run.adapters[provider];
    assert.equal(run.act({ type: 'dispatch' }).outcome, 'port_unavailable');
    assert.equal(run.state.phase, 'queued');
    assert.equal(run.state.dispatchStarted, false);
    assert.equal(run.calls, 0);
    const { effect } = run.act({ type: 'dispatch', provider: port.provider });
    const other = provider === 'codex' ? 'claude' : 'codex';
    assert.throws(() => run.adapters[other].send(effect), TypeError);
    assert.equal(run.act({ type: 'dispatch', provider }).effect, undefined);
    const accepted = await port.send(effect);
    assert.equal(run.receive(accepted).outcome, 'accepted');
    assert.equal(run.state.phase, 'accepted');
    assert.equal(run.act({ type: 'acceptance_timeout' }).outcome, 'ignored');
    const kind = provider === 'claude' ? 'failed' : 'applied';
    assert.equal(run.receive(terminal(accepted, kind)).outcome, kind);
    assert.equal(run.state.phase, kind);
    assert.equal(run.calls, 1);
  });
}

 test('enqueue preserves immutable intent and detects both identifier collisions', () => {
  const input = { ...intent };
  const { records } = enqueue([], input);
  input.head = 'changed';
  assert.equal(records[0].intent.head, 'head');
  assert.throws(() => { records[0].intent.repoId = 'changed'; }, TypeError);
  assert.equal(enqueue(records, intent).outcome, 'duplicate');
  assert.equal(enqueue(records, input).outcome, 'conflict');
  assert.equal(enqueue(records, { ...intent, request: 'changed' }).outcome, 'conflict');
  assert.equal(enqueue(records, { ...intent, requestId: 'other-request' }).outcome, 'conflict');
  assert.throws(() => enqueue([], { ...intent, scope: 'MERGE' }), TypeError);
});

 test('timeouts preserve the dispatch reservation and late authenticated receipts can resolve it', async () => {
  const run = fixture();
  const { effect } = run.act({ type: 'dispatch', provider: 'codex' });
  const message = await run.adapters.codex.send(effect);
  assert.equal(run.act({ type: 'acceptance_timeout' }).outcome, 'reconciling');
  assert.equal(run.act({ type: 'status_unavailable' }).outcome, 'unknown');
  assert.equal(run.act({ type: 'dispatch', provider: 'codex' }).outcome, 'blocked');
  assert.equal(run.receive(message).outcome, 'accepted');
  assert.equal(run.act({ type: 'receipt_timeout' }).outcome, 'reconciling');
  assert.equal(run.receive(message).outcome, 'duplicate');
  assert.equal(run.state.phase, 'reconciling');
  assert.equal(run.act({ type: 'dispatch', provider: 'codex' }).outcome, 'blocked');
  assert.equal(run.receive(terminal(message, 'applied')).outcome, 'applied');
  assert.equal(run.calls, 1);
});

 test('authenticated binding and historical receipts prevent misrouting and stale overwrites', async () => {
  const run = fixture();
  const { effect } = run.act({ type: 'dispatch', provider: 'codex' });
  const accepted = await run.adapters.codex.send(effect);
  const applied = terminal(accepted, 'applied');
  assert.equal(run.receive(applied).outcome, 'rejected');
  assert.equal(run.receive({ ...accepted, principal: { ...accepted.principal, sender: 'other' } }).outcome, 'rejected');
  assert.equal(run.receive({ ...accepted, principal: { ...accepted.principal, provider: 'gemini' } }).outcome, 'rejected');
  for (const field of Object.keys(accepted.receipt.binding)) {
    const binding = { ...accepted.receipt.binding, [field]: field === 'provider' ? 'gemini' : 'other' };
    assert.equal(run.receive({ ...accepted, receipt: { ...accepted.receipt, binding } }).outcome, 'rejected');
  }
  assert.equal(run.receive(accepted).outcome, 'accepted');
  assert.equal(run.receive({ ...applied, receipt: { ...applied.receipt, runId: 'other-run' } }).outcome, 'rejected');
  assert.equal(run.receive({ ...applied, receipt: { ...applied.receipt, resultRef: '' } }).outcome, 'rejected');
  assert.equal(run.receive(applied).outcome, 'applied');
  assert.equal(run.receive(accepted).outcome, 'duplicate');
  assert.equal(run.receive(applied).outcome, 'duplicate');
  assert.equal(run.receive({ ...applied, receipt: { ...applied.receipt, resultRef: 'other-result' } }).outcome, 'conflict');
  assert.equal(run.receive({ ...accepted, receipt: { ...accepted.receipt, runId: 'other-run' } }).outcome, 'conflict');
  const delayed = { ...accepted, receipt: { ...accepted.receipt, eventId: 'accepted-2' } };
  assert.equal(run.receive(delayed).outcome, 'stale');
  assert.equal(run.receive(delayed).outcome, 'duplicate');
  assert.equal(run.receive(terminal(accepted, 'failed')).outcome, 'stale');
  assert.equal(run.state.phase, 'applied');
  assert.deepEqual(run.state.receipts.map(({ eventId }) => eventId), ['accepted-1', 'applied', 'accepted-2', 'failed']);
});
