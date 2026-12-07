# GitHub App でローカルレビューを読み取り検証する

承認済みの使い捨てリポジトリ 1 件で、Hub タスクからのレビューリンク、現在の PR head のチェックとコミットステータス、変更ファイル一覧を確認します。コマンドはメモリー上の架空タスクでソース版 Hub を `127.0.0.1` の空きポートに一時起動し、通常のローカルレビュー API を GET で呼びます。終了時に待ち受けを閉じます。手動の Hub 起動、`runtime/`、ブラウザー、ビルドは不要です。

## 運用者が用意するもの

1. 専用 App を **Only select repositories** で使い捨てリポジトリだけにインストールします。Repository permissions は **Metadata、Pull requests、Checks、Commit statuses、Contents** の Read を使います。保護された base で従来の必須チェック設定を取得する場合は **Administration: Read** も必要です。書き込み権限、Webhook、Actions 権限はこの検証では不要です。[ブランチ取得](https://docs.github.com/en/rest/branches/branches?apiVersion=2022-11-28#get-a-branch)・[従来の保護設定](https://docs.github.com/en/rest/branches/branch-protection?apiVersion=2022-11-28#get-status-checks-protection)・[適用中のブランチルール](https://docs.github.com/en/rest/repos/rules?apiVersion=2022-11-28#get-rules-for-a-branch)
2. supervisor が同一リポジトリ内の試験 PR を用意します。個人データを含まないテキストファイル（例 `smoke.txt`）を変更し、一覧が 30 件以内になるようにします。必須チェックを検証する場合は、base の従来の保護設定で試験用チェックを指定し、PR head SHA に結果を付ける試験用 CI（例 `push` で起動する 1 ジョブ）を用意します。同じ名前で複数の結果が残る再実行は、判定が曖昧になるため試験には新しい head を使います。
3. supervisor が App の承認済み発行元から対象 repository ID と読み取り権限に絞った短期インストールトークンを発行し、秘密管理から smoke のプロセス環境へ直接渡します。PAT、OAuth、GitHub CLI やコネクターのユーザー認証を渡さないでください。秘密値は引数、ファイル、シェル履歴、ログに残さないでください。発行には App JWT とインストール ID が必要です。JWT や App の秘密鍵は smoke に渡しません。[インストールトークン発行](https://docs.github.com/en/apps/creating-github-apps/authenticating-with-a-github-app/generating-an-installation-access-token-for-a-github-app)

| 環境変数 | 設定 |
| --- | --- |
| `HUB_GITHUB_CANARY_ENABLED`、`HUB_GITHUB_LIVE_REVIEW_ENABLED` | どちらも `1` |
| `HUB_GITHUB_INSTALLATION_ID` | 承認済みのインストールの数値 ID |
| `HUB_GITHUB_REPOSITORY_ID`、`HUB_GITHUB_OWNER_ID` | 承認済みのリポジトリと所有者の数値 ID |
| `HUB_GITHUB_TOKEN_INSTALLATION_ID` | 発行元が指定したトークンのインストール ID |
| `HUB_GITHUB_INSTALLATION_TOKEN`、`HUB_GITHUB_TOKEN_EXPIRES_AT` | インストールトークンと有効期限（タイムゾーン付き ISO 8601） |

## 実行

リポジトリのルートで Node.js 22 以降を使います。引数には、運用者が確認した正式な `OWNER/REPO`、PR 番号、現在の base と head の完全な SHA、その PR で変更したファイル名を指定します。

```text
node scripts/github-local-smoke.mjs OWNER/REPO 7 BASE_SHA HEAD_SHA smoke.txt
```

既定の期待値は `private` です。承認済みの公開リポジトリに架空データだけを置く試験では、`--expected-visibility public` を末尾に付けます。`--expected-visibility private` で既定値を明示することもできます。どちらも、対象 1 件に限定された短期 App インストールトークンと、インストール・リポジトリ・所有者の ID および正式なリポジトリ名の照合が必要です。GitHub API へのリクエストはすべて同じ App 認証を使います。

必須チェックを設けない試験では、保護されていない base を使い、末尾に `--allow-no-required-checks` を付けます。base の SHA と適用中のルールを取得して必須チェックが存在しないことを確認できた場合に限り、観測結果が 0 件でも成功します。フラグを外した同じ試験は `no-required-checks-not-allowed` になります。

| 結果 | 確認すること |
| --- | --- |
| `pass`（終了 0） | リポジトリ、PR、base/head、CI 応答と変更ファイルを照合済み。必須チェックありの場合は、各コンテキストに一意に対応する現在 head の成功を確認済み。 |
| `unknown-policy`（終了 1） | 保護済み base の従来の必須チェック設定には、公開時も Administration: Read が必要。403 や 404、想定外ルール、ページ未取得、発行元 App の設定を確認できない従来コンテキスト、取得中の設定変更は未確認となる。ルールセットだけで保護されていて従来設定が 404 の場合も同じ扱い。公開指定や `--allow-no-required-checks` で未確認の設定を通過させることはできない。 |
| `repository-visibility-mismatch`（終了 1） | GitHub のリポジトリ情報と指定した公開・非公開が一致することを確認。 |
| `stale-revision`、`pull-changed`、`stale-ci`（終了 1） | base/head の移動や照会中の変更、現在 head と異なる結果、観測期限を確認。古い head を引数にして失敗することを確認できる。 |
| `required-checks-unproven`（終了 1） | 現在 head で必須結果が欠落、未成功、発行元不一致、または複数候補。古い SHA の CI は現在の必須チェックを満たさない。 |
| `credential-unavailable`、`installation-scope-mismatch`、`provider-error`（終了 1） | 発行元と両インストール ID、期限、対象 ID を確認。発行トークンの閲覧可能リポジトリが対象 1 件であることを確認する。401 は期限と発行元、403/404 は `operation` に対応する App 権限と対象リポジトリを確認する。 |
| `configuration`（終了 2） | 引数、両方の有効化フラグ、数値 ID、完全な SHA を確認。既に `HUB_LOCAL_REVIEW_REPOSITORY` が設定されている場合は引数と同じ正式名を使う。 |

CLI は判定、件数、成功時の対象 ID と SHA を出力します。CI の照合対象は `ciTarget: "pr-head"` と `ciSha` に示します。`testMerge: "not-collected"` は、GitHub が作るテストマージコミットの結果を取得していないことを示します。GitHub はテストマージコミットにステータスがある場合、その結果をマージ判定に使います。[必須ステータスチェックのトラブルシューティング](https://docs.github.com/ja/pull-requests/how-tos/merge-and-close-pull-requests/troubleshooting-required-status-checks)

GitHub の生レスポンス、パッチ、トークンは出力しません。ファイルの照合は PR の前後の SHA と件数に基づきます。GitHub のファイル一覧 API は SHA で固定できないため、検証中は試験 PR と base を動かさないでください。

## 自動テストと残る接続

```sh
node --test scripts/github-local-smoke.test.mjs apps/local-hub/review-bridge.test.mjs project-overview/adapters/github-readonly.test.mjs project-overview/github-review-files.test.mjs project-overview/github-review.test.mjs packages/hub-review-permit/permit.test.mjs
npm test
```

自動テストはローカル HTTP 経路を実際に呼び、GitHub の応答だけを差し替えます。実接続では supervisor が正しい SHA での成功、古い SHA での拒否、必須チェックなしを許可したときの結果を比較します。保護された試験 base では、必要に応じて発行時に Administration Read を省いたトークンでも実行し、権限エラーが `unknown-policy` のままになることを確認できます。

ローカルタスクの正式な PR URL からレビューを開く経路は既存です。全体をつなぐには、許可された実行から作成した PR をタスク・実行試行へ結び付ける永続記録、base/head と実際にテストしたマージ候補への CI 証跡の紐付け、現行版に対する認可済みレビュー判断、そして元のタスクへのレビュー結果の記録と確認が必要です。[承認ゲート](../packages/hub-review-permit/README.md) はシャドー判定で、検証済み CI 種別、テスト対象、承認者、依存関係を別途要求します。smoke の成功出力でも `mergeAuthorized` は `false` です。

## 公開フィクスチャ PR #1 のローカル差し戻し

[Xpotato1024/hub-github-fixture PR #1](https://github.com/Xpotato1024/hub-github-fixture/pull/1) 専用の CLI です。Node.js 22.13 以降で、上記の読み取り専用 App 設定を使用します。固定したリポジトリと所有者の ID、開いている PR の ID、完全な base/head SHA、`integration-marker.txt` 1 件のパッチ、現在の head の必須チェックを、既存のローカル Hub レビュー経路で照合します。

登録済みの試験用一時保存先に新しい SQLite の絶対パスを指定します。1 回の試験では同じ DB を使用します。`FEEDBACK` には架空の修正依頼だけを入力します。

```text
node scripts/github-fixture-handoff.mjs read BASE_SHA HEAD_SHA
node scripts/github-fixture-handoff.mjs init ABSOLUTE_FIXTURE_DB
node scripts/github-fixture-handoff.mjs request-changes ABSOLUTE_FIXTURE_DB BASE_SHA HEAD_SHA COMMAND_ID "検証用のマーカーを更新してください"
node scripts/github-fixture-handoff.mjs inspect ABSOLUTE_FIXTURE_DB
```

`read` は台帳を変更しません。必須ポリシーが未確認の場合、現在の PR・CI・パッチが観測できても、`unknown-policy` と `handoffEligible:false` を返します。差し戻し操作はその場で証拠を再取得し、同じ条件で書き込みを拒否します。試験用 App の権限を変更せず、観測できた証拠と手続きの可否を記録してください。

`request-changes` は操作端末の本人が明示実行します。[#55](https://github.com/Xpotato1024/Xpotato-Hub/pull/55) の直接引き渡しを使い、[#58](https://github.com/Xpotato1024/Xpotato-Hub/pull/58) と同じく、元の提出参照から同じタスク `github-fixture-pr-1` の別の試行へ引き渡します。元の提出は架空の記録です。割当先は固定の試験用キューです。引き渡しと次の試行を 1 トランザクションで保存します。同じレビュー対象には 1 件だけ確定し、現在の版とポリシーを再確認できる同一コマンドの再送には同じレシートを返します。`inspect` で PR ID・base/head・元と次の試行 ID を確認できます。

この入口で実行する範囲はローカル台帳への割当までです。Runner の受領・起動、修正版の再提出、GitHub 上のレビュー送信・承認・マージは未接続です。テストマージの CI も検証範囲外です。GitHub 応答を差し替えた HTTP と SQLite の通し検証は `node --test scripts/github-fixture-handoff.test.mjs` で実行できます。
