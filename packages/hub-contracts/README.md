# Hub work-claim contract

`claimWork` submits one command to `WorkClaimStore`. The authenticated runtime supplies the runner ID separately from the request. IDs are opaque, case-sensitive ASCII tokens of up to 128 characters. Generate globally unique request IDs and reuse an ID only when retrying the same intent.

`decideWorkClaim` is the shared rule for adapters and the test fixture. The adapter supplies the journal entry keyed by request ID, the current grant for the runner and exact workspace, project, and repo, the scoped work row, and storage time in Unix milliseconds. Apply the decision within the same atomic boundary as those reads. A claim must commit its receipt, new owner, and incremented revision together. Protect the grant and work state from changes between authorization and commit, enforce journal uniqueness, and evaluate expiry at the point where the operation takes effect. Re-evaluate a failed CAS using fresh state and time.

The journal binds the first committed outcome, including denials and revision conflicts, to the request ID, runner, scope, work ID, and expected revision. A matching retry by the same authenticated runner returns the original receipt even after grant expiry. This lookup has no work effect. The same runner gets `request-id-conflict` for changed input, and another runner gets `denied`. A fresh attempt after a terminal outcome requires a new request ID. An ambiguous store failure can be retried with the original request ID.

Run the fixtures with Node 24 using `node --test packages/hub-contracts/work-claim.test.ts packages/hub-contracts/work-claim-sqlite.test.ts`.

The SQLite experiment uses synthetic data, a fixed storage clock, and separate worker connections to an on-disk temporary database. It checks the durable work row and request journal after competing claims, rollback, replay after response loss and reopening, and a grant revoked before a claim. Snapshot restore and D1 lease parity remain unverified. D1 testing remains a prerequisite for a merge recommendation on PR #24. No deployment is involved.

## 初回所有者パスキー登録

通信仕様は [ADR-0120](../../docs/decisions/ADR-0120-provider-login-authority.md#初回所有者パスキー登録の通信契約) に記載する。[`owner-bootstrap.mjs`](./owner-bootstrap.mjs) は JSDoc のデータ型と、ブラウザーおよび Node で動く共有バリデーターを公開する。

Node 側の `apps/local-runner/owner-passkey-store.mjs` は `../../packages/hub-contracts/owner-bootstrap.mjs` から要求と成功応答のバリデーターを import する。ブラウザー側は UI の ES モジュールと同じ配布ディレクトリにこの `.mjs` を含め、`import { isOwnerBootstrapExchangeResult, isOwnerBootstrapFinishResult, isOwnerBootstrapChallengeCurrent } from './owner-bootstrap.mjs'` で取り込む。ブラウザーへは JavaScript として配信する。現在時刻は `isOwnerBootstrapChallengeCurrent(expiresAt, Date.now())` のように呼び出し側から渡す。

Node 24 で `node --test packages/hub-contracts/owner-bootstrap.test.mjs packages/hub-contracts/owner-bootstrap-producer.test.mjs` を実行する。生産側テストは合成データとインメモリ SQLite を使う。
