# Hub work-claim contract

`claimWork` submits one command to `WorkClaimStore`. The authenticated runtime supplies the runner ID separately from the request. IDs are opaque, case-sensitive ASCII tokens of up to 128 characters. Generate globally unique request IDs and reuse an ID only when retrying the same intent.

`decideWorkClaim` is the shared rule for adapters and the test fixture. The adapter supplies the journal entry keyed by request ID, the current grant for the runner and exact workspace, project, and repo, the scoped work row, and storage time in Unix milliseconds. Apply the decision within the same atomic boundary as those reads. A claim must commit its receipt, new owner, and incremented revision together. Protect the grant and work state from changes between authorization and commit, enforce journal uniqueness, and evaluate expiry at the point where the operation takes effect. Re-evaluate a failed CAS using fresh state and time.

The journal binds the first committed outcome, including denials and revision conflicts, to the request ID, runner, scope, work ID, and expected revision. A matching retry by the same authenticated runner returns the original receipt even after grant expiry. This lookup has no work effect. The same runner gets `request-id-conflict` for changed input, and another runner gets `denied`. A fresh attempt after a terminal outcome requires a new request ID. An ambiguous store failure can be retried with the original request ID.

Run the fixtures with Node 24 using `node --test packages/hub-contracts/work-claim.test.ts packages/hub-contracts/work-claim-sqlite.test.ts`.

The SQLite experiment uses synthetic data, a fixed storage clock, and separate worker connections to an on-disk temporary database. It checks the durable work row and request journal after competing claims, rollback, replay after response loss and reopening, and a grant revoked before a claim. Snapshot restore and D1 lease parity remain unverified. D1 testing remains a prerequisite for a merge recommendation on PR #24. No deployment is involved.
