# Hub work-claim contract

`claimWork` submits one command to `WorkClaimStore`. The authenticated runtime supplies the runner ID separately from the request. IDs are opaque, case-sensitive ASCII tokens of up to 128 characters. Generate globally unique request IDs and reuse an ID only when retrying the same intent.

`decideWorkClaim` is the shared rule for adapters and the test fixture. The adapter supplies the journal entry keyed by request ID, the current grant for the runner and exact workspace, project, and repo, the scoped work row, and storage time in Unix milliseconds. Apply the decision within the same atomic boundary as those reads. A claim must commit its receipt, new owner, and incremented revision together. Protect the grant and work state from changes between authorization and commit, enforce journal uniqueness, and evaluate expiry at the point where the operation takes effect. Re-evaluate a failed CAS using fresh state and time.

The journal binds the first committed outcome, including denials and revision conflicts, to the request ID, runner, scope, work ID, and expected revision. A matching retry by the same authenticated runner returns the original receipt even after grant expiry. This lookup has no work effect. The same runner gets `request-id-conflict` for changed input, and another runner gets `denied`. A fresh attempt after a terminal outcome requires a new request ID. An ambiguous store failure can be retried with the original request ID.

Run the fixtures with Node 24 using `node --test packages/hub-contracts/work-claim.test.ts packages/hub-contracts/work-claim-sqlite.test.ts`.

The SQLite experiment uses synthetic data, a fixed storage clock, and separate worker connections to an on-disk temporary database. It checks the durable work row and request journal after competing claims, rollback, replay after response loss and reopening, and a grant revoked before a claim. Snapshot restore and D1 lease parity remain unverified. D1 testing remains a prerequisite for a merge recommendation on PR #24. No deployment is involved.

## R2 D1 互換性のローカル検証

`work-claim-d1.proof.ts` は合成データ専用です。`prepare().bind()` で入力を渡し、1 回の `batch()` で結果の記録とレシートの取得を行います。初回の記録時に、完全一致するスコープ、SQLite の時刻に対する grant の有効期限、作業の revision と所有者を判定します。成功時は INSERT トリガーで所有者と revision を更新します。認証済みランナーと入力が一致する再送には、有効期限後でも記録済みのレシートを返します。D1 API の参照先は [Cloudflare D1 Database API](https://developers.cloudflare.com/d1/worker-api/d1-database/) です。

Node 24 で `npm test` を実行できます。`HUB_D1_PROOF_TEMP_ROOT` が未設定または空の場合、D1 テストは OS の一時ディレクトリを使います。一時ファイルの配置先を指定する場合は、`HUB_D1_PROOF_TEMP_ROOT` に既存のディレクトリの絶対パスを設定します。D1 テストだけを実行するには、次のコマンドを使います。

```sh
node --test packages/hub-contracts/work-claim-d1.test.ts
```

SQLite のテスト用 binding は `batch()` をトランザクションで模擬します。固定したストレージ時刻で #24 の `decideWorkClaim` と SQL の新規要求の判定を照合し、別接続での競合、書き込み後の中断、コミット後の応答消失、DB を開き直した後の再送を検証します。

Node 24 と Wrangler のロックに合わせた Miniflare `5.20261207.1` で、ローカル D1 binding のスモークテストを実行します。`HUB_MINIFLARE_TEMP_ROOT` に作成済みの空のタスク専用一時ディレクトリの絶対パスを設定し、リポジトリのルートから実行します。依存パッケージはその一時ディレクトリにインストールします。設定の変換には Wrangler と同じ `convertV4MiniflareOptions` を使います。永続化設定を省略したローカル D1 に合成データを投入します。

```sh
(
  set -e
  : "${HUB_MINIFLARE_TEMP_ROOT:?Set the absolute path to an empty task temporary directory}"
  export TMPDIR="$HUB_MINIFLARE_TEMP_ROOT" TMP="$HUB_MINIFLARE_TEMP_ROOT" TEMP="$HUB_MINIFLARE_TEMP_ROOT"
  mkdir "$HUB_MINIFLARE_TEMP_ROOT/packages"
  cp -R packages/hub-contracts "$HUB_MINIFLARE_TEMP_ROOT/packages/"
  npm install --prefix "$HUB_MINIFLARE_TEMP_ROOT" --cache "$HUB_MINIFLARE_TEMP_ROOT/npm-cache" --ignore-scripts --no-audit --no-fund --save-exact miniflare@5.20261207.1
  node "$HUB_MINIFLARE_TEMP_ROOT/packages/hub-contracts/work-claim-d1-miniflare.smoke.mjs"
)
```

スモークテストの範囲は grant の期限判定、claim、grant 削除後の再送です。`Local Miniflare D1 smoke passed` が出力され、コマンドが終了コード `0` を返した場合に限り、対象リビジョンのローカル互換性を確認済みと記録します。Miniflare 5.20261207.1 でローカル D1 のスモークテストが通過しました。SQLite の競合・中断テストの範囲はローカルの shim までです。ホストされた D1 での競合や障害時の挙動、スナップショット復元、判定からコミットまでに期限をまたぐ場合の lease 同等性は未検証です。
