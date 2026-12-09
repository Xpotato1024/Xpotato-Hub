import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { createOwnerConsentSession } from '../../apps/local-hub/owner-consent-session.mjs';

const [action, filename, ...extra] = process.argv.slice(2);
assert.ok(
  ['approve', 'check-approved', 'revoke', 'check-revoked'].includes(action) &&
    filename && extra.length === 0,
  'Expected a lifecycle action and fixture database argument',
);

const queue = 'fixture-queue';
const operation = 'fixture-operation';
const db = new DatabaseSync(filename, {
  readOnly: action === 'check-approved' || action === 'check-revoked',
});

try {
  if (action === 'approve') {
    db.exec(`
      CREATE TABLE consent (
        queue TEXT NOT NULL,
        operation TEXT NOT NULL,
        state TEXT NOT NULL CHECK (state IN ('active', 'revoked')),
        PRIMARY KEY (queue, operation)
      )
    `);
  }

  const lookup = db.prepare('SELECT state FROM consent WHERE queue = ? AND operation = ?');
  const isAllowed = (requestedQueue, requestedOperation) =>
    requestedQueue === queue && requestedOperation === operation &&
    lookup.get(requestedQueue, requestedOperation)?.state === 'active';

  if (action === 'approve') {
    const target = Object.freeze({ queue, operation });
    const controller = new AbortController();
    const session = Object.freeze({ id: 'fixture-startup', signal: controller.signal });
    const proofs = new WeakMap();
    const insert = db.prepare('INSERT INTO consent VALUES (?, ?, ?)');
    const now = Date.now();
    let committed = 0;

    const consent = createOwnerConsentSession({
      target,
      readVerifiedStartupSession: () => session,
      verifyTransportProof: (handle) => proofs.get(handle),
      authorize: ({ target: boundTarget, session: boundSession }) => {
        if (boundTarget !== target || boundSession !== session || session.signal.aborted) {
          return false;
        }
        assert.equal(insert.run(boundTarget.queue, boundTarget.operation, 'active').changes, 1);
        committed += 1;
        return true;
      },
      clock: () => now,
    });

    try {
      assert.equal(isAllowed(queue, operation), false);
      const challenge = consent.issue(now + 1_000);
      assert.ok(challenge, 'Expected a fixture challenge');

      const exactProof = Object.freeze({});
      const wrongProof = Object.freeze({});
      const receipt = { ...challenge, target, session, accepted: true };
      proofs.set(exactProof, Object.freeze(receipt));
      proofs.set(wrongProof, Object.freeze({
        ...receipt,
        target: Object.freeze({ ...target, queue: 'other-queue' }),
      }));

      assert.equal(await consent.redeem(wrongProof), false);
      assert.equal(lookup.get(queue, operation), undefined);
      assert.equal(isAllowed(queue, operation), false);
      assert.equal(await consent.redeem(exactProof), true);
      assert.equal(isAllowed(queue, operation), true);
      assert.equal(await consent.redeem(exactProof), false);
      assert.equal(committed, 1);
      assert.equal(isAllowed('other-queue', operation), false);
      assert.equal(isAllowed(queue, 'other-operation'), false);
    } finally {
      consent.stop();
    }
  } else if (action === 'check-approved') {
    assert.equal(lookup.get(queue, operation)?.state, 'active');
    assert.equal(isAllowed(queue, operation), true);
    assert.equal(isAllowed('other-queue', operation), false);
    assert.equal(isAllowed(queue, 'other-operation'), false);
  } else {
    if (action === 'revoke') {
      assert.equal(lookup.get(queue, operation)?.state, 'active');
      const revoke = db.prepare(
        'UPDATE consent SET state = ? WHERE queue = ? AND operation = ? AND state = ?',
      );
      assert.equal(revoke.run('revoked', queue, operation, 'active').changes, 1);
    }
    assert.equal(lookup.get(queue, operation)?.state, 'revoked');
    assert.equal(isAllowed(queue, operation), false);
  }
} finally {
  db.close();
}
