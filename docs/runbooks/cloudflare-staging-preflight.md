# Cloudflare staging preflight

This preflight builds the Worker fixture from #39. OpenTofu staging from #40 owns the infrastructure workflow. The preflight always invokes Wrangler with `--dry-run`. It does not authenticate, apply infrastructure, or publish the Worker.

## Offline candidate

Use the committed fixture files from the revision under review, Node.js supported by the installed Wrangler release, and an already installed stable Wrangler 4 or newer. Use the package's `bin/wrangler.js` JavaScript entry. The command accepts local paths relative to your current directory, or absolute paths. From the repository root in PowerShell, set `$FixtureConfig` to the fixture's `wrangler.toml`, `$WranglerEntry` to the installed package's `bin/wrangler.js`, and `$CandidateDir` to a new directory under an existing disposable parent.

```powershell
node --test ./scripts/cloudflare/staging-preflight.test.mjs
node ./scripts/cloudflare/staging-preflight.mjs "$FixtureConfig" "$WranglerEntry" "$CandidateDir"
```

The committed config is limited to the five fixture settings, including both public endpoint flags set to `false` and the sibling `worker.mjs` entry. All other keys and sections are rejected, including routes, credentials, bindings, build hooks, and named environments. The build copies only those two files into its disposable working directory and gives Wrangler a fresh home and a restricted environment. Keep network access disabled for an offline verification run.

On success, inspect `bundle/worker.js` under `$CandidateDir` and retain the Wrangler version and fixture revision with the review evidence. Keep the candidate disposable. A failed run exits nonzero and removes the candidate directory it created. A pre-existing output directory is rejected and preserved.

## Local review Worker runtime smoke

Run this optional check from the repository root with network access disabled. Point `$WranglerEntry` to the `bin/wrangler.js` from the existing locked Wrangler installation. The script resolves Miniflare from that installation.

```powershell
node --experimental-import-meta-resolve ./scripts/cloudflare/review-worker-runtime.smoke.mjs "$WranglerEntry"
```

The smoke uses a disposable loopback emulator with inert settings and no credentials. It checks denial on both fixture routes, empty HEAD responses, `Cache-Control: no-store`, and the Worker’s 404 and 405 responses. Actual Cloudflare Access behavior requires separate staging verification.

## Staging gate

1. From `infra/cloudflare/staging`, use OpenTofu 1.10.7 and run `tofu fmt -check`. Follow the mock-provider and plan-only guards in the [Cloudflare staging workflow](../../.github/workflows/cloudflare-staging.yml) before running `tofu init -backend=false -lockfile=readonly -input=false` and `tofu validate`. Use a prepared locked provider mirror when running without network access. Confirm `staging.tftest.hcl` is the only discovered test fixture before running `tofu test -no-color`. Stop on any guard or command failure, or unless there is exactly one summary line reading `Success! 11 passed, 0 failed.` The tests check the planned configuration for the existing staging Worker ID, not live DNS, Access, or D1.
2. Remain gated until the Cloudflare account and staging zone are identified, the Access owner confirms the required permissions and approves the staging hostname, application, and identity policy, and an authorized operator has independently verified account access. `wrangler whoami` on LLM-01 reported no authenticated identity. Stop at the offline candidate while that prerequisite is missing.
3. After a separately authorized staging release, verify that a request with no Access JWT cannot reach protected content. Access may challenge the request before it reaches the Worker. Also verify that an authenticated identity excluded by the policy is denied and that an approved identity can reach the fixture. Stop the release if either negative check can access protected content or if the positive control fails. Offline bundle inspection and mock tests leave these live checks pending.

## ホスト型 D1 の事前確認（将来の任意ゲート）

ホスト型 D1 を採用する場合に限り、別途承認を得て実施する。現行のデプロイ手順の対象外で、ホスト環境での計測は未実施。

1. 承認後、対象の Cloudflare アカウントのプランと、関連する本番 Worker の D1 バインディングの接続先を読み取り専用で確認する。Workers Free では、D1 の日次読み取り行数枠と日次書き込み行数枠は別々に集計され、それぞれ同一アカウント内の全 D1 データベースで共有される。いずれかの枠に達すると、枠がリセットされるまで D1 のクエリはエラーになる。ステージングで枠を消費すると、接続先を分けていても本番のクエリに影響し得る。接続先の分離と、読み取り・書き込みそれぞれの使用量および残り枠の余裕を確認できるまで計測を見送る。[D1 の料金と無料枠](https://developers.cloudflare.com/d1/platform/pricing/)
2. Workers の支出上限は、プラン内の利用分を超えたリクエストと CPU 時間の料金に対してアカウント全体で適用される。到達すると同じアカウントの本番 Worker の呼び出しも拒否され得る。D1 の無料枠とは別に確認し、請求設定、上限、プラン、バインディングなどの構成変更は行わない。[Workers の支出上限](https://developers.cloudflare.com/workers/platform/spend-management/)
3. 承認済みの使い捨てホスト型ステージングでの受入確認は、対象なしのポーリングや取得条件を満たさないケースなど、バッチ内の各 SQL 文を含む実行経路全体で D1 への書き込みがゼロと事前に確認できたケースに限る。架空データの投入、書き込みを伴うかゼロと確認できない取得成功・同一リクエストの再送、クォータ超過の検証はローカルの fixture で行う。ホスト側では各文の結果から `meta.rows_read`、`meta.rows_written`、`meta.total_attempts` を確認し、ケースと文の位置ごとの集計値だけを記録する。`meta.rows_written` がゼロ以外、または欠測でゼロを確認できない場合は受入確認を中止する。欠測は欠測として扱い、SQL、バインド値、結果行、識別子はログに残さない。[D1 の返却オブジェクト](https://developers.cloudflare.com/d1/worker-api/return-object/)
4. クォータ超過はテスト用 fixture で再現し、実際の枠は使い切らない。エラー時は「利用不可」を表示し、最後に確認できた読み取り状態を保持する。「対象なし」への置き換え、別の書き込み主体の起動、フェイルオーバーはいずれも行わない。
