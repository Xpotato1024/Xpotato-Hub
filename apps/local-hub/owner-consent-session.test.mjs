import assert from 'node:assert/strict';
import test from 'node:test';
import { createOwnerConsentSession } from './owner-consent-session.mjs';

function fixture(verifyTransportProof, authorize) {
  const controller = new AbortController();
  const session = Object.freeze({ id: 'startup', signal: controller.signal });
  const target = Object.freeze({ queueId: 'queue' });
  const authorizations = [];
  let now = 10;
  let activeSession = session;
  const proofs = new WeakMap();
  const binder = createOwnerConsentSession({
    target,
    readVerifiedStartupSession: () => activeSession,
    verifyTransportProof: verifyTransportProof ?? (proof => proofs.get(proof)),
    clock: () => now,
    authorize: authorize ?? (scope => {
      authorizations.push(scope);
      return true;
    }),
  });

  function proof(receipt, overrides) {
    const handle = {};
    proofs.set(handle, {
      ...receipt, target, session, accepted: true, ...overrides,
    });
    return handle;
  }

  return {
    binder, controller, target, session, authorizations, proof,
    setNow: value => { now = value; },
    setStartupSession: value => { activeSession = value; },
  };
}

test('verified approval authorizes exactly once across concurrent and later duplicates', async () => {
  const { binder, target, session, authorizations, proof } = fixture();
  const receipt = binder.issue(20);
  assert.match(receipt.nonce, /^[A-Za-z0-9_-]+$/u);
  const accepted = proof(receipt);
  const results = await Promise.all([binder.redeem(accepted), binder.redeem(accepted)]);
  assert.deepEqual(results, [true, false]);
  assert.equal(await binder.redeem(accepted), false);
  assert.equal(authorizations.length, 1);
  assert.equal(authorizations[0].target, target);
  assert.equal(authorizations[0].session, session);
});

test('missing or foreign proof and invalid bindings leave the receipt usable', async () => {
  const { binder, target, session, authorizations, proof } = fixture();
  const receipt = binder.issue(20);
  assert.equal(await binder.redeem(), false);
  assert.equal(await binder.redeem({ ...receipt, target, session, accepted: true }), false);
  for (const overrides of [
    { target: { ...target } },
    { session: { ...session } },
    { expiresAt: '20' },
    { accepted: 1 },
    { nonce: `${receipt.nonce}x` },
  ]) {
    assert.equal(await binder.redeem(proof(receipt, overrides)), false);
  }
  assert.deepEqual(authorizations, []);
  assert.equal(await binder.redeem(proof(receipt)), true);
});

test('expiry is exclusive and is checked again after verification', async () => {
  const { binder, authorizations, proof, setNow } = fixture();
  assert.equal(binder.issue('20'), undefined);
  const receipt = binder.issue(20);
  const attempt = binder.redeem(proof(receipt));
  setNow(20);
  assert.equal(await attempt, false);
  assert.deepEqual(authorizations, []);
});

test('invalid and duplicate issue attempts preserve the current receipt', async () => {
  const { binder, authorizations, proof } = fixture();
  const receipt = binder.issue(20);
  assert.equal(binder.issue('30'), undefined);
  assert.equal(binder.issue(30), undefined);
  assert.equal(await binder.redeem(proof(receipt)), true);
  assert.equal(authorizations.length, 1);
});

test('startup abort invalidates a receipt while the verifier is pending', async () => {
  let finishVerification;
  const verification = new Promise(resolve => { finishVerification = resolve; });
  const { binder, controller, target, session, authorizations } = fixture(() => verification);
  const receipt = binder.issue(20);
  const attempt = binder.redeem({});
  controller.abort();
  finishVerification({ ...receipt, target, session, accepted: true });
  assert.equal(await attempt, false);
  assert.equal(binder.issue(30), undefined);
  assert.deepEqual(authorizations, []);
});

test('startup identity replacement invalidates a receipt during async verification', async () => {
  let finishVerification;
  const verification = new Promise(resolve => { finishVerification = resolve; });
  const { binder, target, session, authorizations, setStartupSession } = fixture(() => verification);
  const receipt = binder.issue(20);
  const attempt = binder.redeem({});
  const replacementController = new AbortController();
  setStartupSession(Object.freeze({ id: session.id, signal: replacementController.signal }));
  assert.equal(session.signal.aborted, false);
  finishVerification({ ...receipt, target, session, accepted: true });
  assert.equal(await attempt, false);
  setStartupSession(session);
  assert.equal(binder.issue(30), undefined);
  assert.deepEqual(authorizations, []);
});

test('cancel requires the pending nonce and clears the receipt once', async () => {
  const { binder, authorizations, proof } = fixture();
  const receipt = binder.issue(20);
  assert.equal(binder.cancel(`${receipt.nonce}x`), false);
  assert.equal(binder.cancel(receipt.nonce), true);
  assert.equal(binder.cancel(receipt.nonce), false);
  assert.equal(await binder.redeem(proof(receipt)), false);
  assert.deepEqual(authorizations, []);
});

test('cancellation invalidates the receipt even after a replacement is issued', async () => {
  const { binder, authorizations, proof } = fixture();
  const receipt = binder.issue(20);
  const attempt = binder.redeem(proof(receipt));
  assert.equal(binder.cancel(receipt.nonce), true);
  const replacement = binder.issue(20);
  assert.equal(await attempt, false);
  assert.deepEqual(authorizations, []);
  assert.equal(await binder.redeem(proof(replacement)), true);
});

test('verified refusal consumes the receipt without authorizing', async () => {
  const { binder, authorizations, proof } = fixture();
  const receipt = binder.issue(20);
  assert.equal(await binder.redeem(proof(receipt, { accepted: false })), false);
  assert.equal(await binder.redeem(proof(receipt)), false);
  assert.deepEqual(authorizations, []);
});

for (const refusal of [false, undefined]) {
  test(`authorize returning ${refusal} fails redemption and consumes the nonce`, async () => {
    let attempts = 0;
    const { binder, proof } = fixture(undefined, async () => {
      attempts += 1;
      return refusal;
    });
    const receipt = binder.issue(20);
    const accepted = proof(receipt);
    assert.equal(await binder.redeem(accepted), false);
    assert.equal(await binder.redeem(accepted), false);
    assert.equal(attempts, 1);
  });
}
