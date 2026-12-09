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

## 初回所有者の同意 IPC

Hub は検証済みのローカル IPC 接続でチャレンジを一件送る。ランチャーは同じ接続で、受信した nonce と明示的な承諾または拒否を含む受領票を返す。OS ごとの接続相手の検証要件は [ADR-0120](../../docs/decisions/ADR-0120-provider-login-authority.md) を参照する。ネイティブアダプターの実装は後続作業とする。

| フレーム | バイト列（先頭から） | 全長 |
| --- | --- | --- |
| チャレンジ | 版 `0x01`、種別 `0x01`、nonce 32 バイト | 34 バイト |
| 受領票 | 版 `0x01`、種別 `0x02`、同じ nonce 32 バイト、拒否 `0x00` または承諾 `0x01` | 35 バイト |

各識別値と同意結果は 1 バイトで表す。nonce の幅は既存の Hub が OS の乱数源から取得する 256 ビットに由来する。固定長は版・種別・nonce と受領票の結果バイトから決まり、パディングは設けない。アダプターや定数の生成ツールは [`owner-consent-wire.mjs`](./owner-consent-wire.mjs) のエクスポートを数値の正本として参照する。

Node 用のエンコーダーは Hub と同じパディングなしの正規 Base64url nonce を受け取り、受領票では boolean の `accepted` を要求する。出力は `Buffer`。デコーダーは呼び出し中に内容が変わらない `Uint8Array`（`Buffer` を含む）の完全な一フレームを受け取り、`{ nonce }` または `{ nonce, accepted }` を返す。形式違反では `TypeError` を送出する。ブラウザー配布の対象外とする。

アダプターがフレーム境界の確定と接続相手の認証を担う。Hub は検証済みの受領票を現在の nonce に照合し、対象、起動セッション、有効期限を Hub 内の状態から取得する。コーデックの成功はバイト列の形式だけを示す。単回消費と認可は [`owner-consent-session.mjs`](../../apps/local-hub/owner-consent-session.mjs) が担う。

Node 24 で `node --test packages/hub-contracts/owner-consent-wire.test.mjs` を実行する。
