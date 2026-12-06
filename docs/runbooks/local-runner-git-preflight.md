# Runner の Git 事前確認

既に登録済みのローカル Runner で、承認したチェックアウトの HEAD と変更状況を確認します。`local-git-preflight-v1` は Runner 上の Git を読み取り専用で呼び出します。対象の指定は論理リポジトリ ID と完全なコミット SHA です。

## 設定と実行

1. Runner の管理者は、Runner 設定 JSON に以下の `gitPreflight` を追加します。`checkouts` の値には管理者が確認したローカルの正規絶対パスを指定します。Windows では `cmd\git.exe` のラッパーを介さず、インストール済みのネイティブ Git を直接指定します。以下は Git for Windows の例です。

   ```json
   {
     "gitPreflight": {
       "executable": "C:\\Program Files\\Git\\mingw64\\bin\\git.exe",
       "checkouts": { "demo-repo": "C:\\dev\\demo-repo" }
     }
   }
   ```

2. Hub の管理者は、既存の Runner 名と端末証明書のフィンガープリントを照合して、論理 ID ごとに承認します。既存のローカル運用で使用している `$Node`、`$Hub`、`$Db`、`$Runner`、`$Config` を使います。

   ```powershell
   & $Node $Hub $Db approve-git $RunnerName $Fingerprint demo-repo
   & $Node $Hub $Db dispatch-git $RunnerName git-check-1 demo-repo $ExpectedSha
   & $Node $Runner $Config run
   & $Node $Hub $Db inspect
   ```

   `$ExpectedSha` は確認したいコミットの小文字の完全 SHA（40 または 64 桁）です。`inspect` では `gitGrants` と、作業 ID に対応する `scope`、`expectedSha`、`result` を確認できます。同じ入力での再送には同じ作業 ID を使います。新しい確認には新しい作業 ID を使います。起動確認が不明になった場合は、既存の `reconcile` 手順で該当の作業 ID と試行 ID を照合します。[ローカル Runner パイロット](../../apps/local-runner/README.md)

## 結果の読み方

| `status` | 意味 |
| --- | --- |
| `matched` | HEAD が期待 SHA と一致し、Git が報告する変更はありません。 |
| `mismatch` | HEAD が期待 SHA と異なります。`dirty` で変更の有無を確認できます。 |
| `dirty` | HEAD は一致し、ステージ済み・未ステージ・未追跡（無視設定の対象を除く）の変更があります。 |
| `error` | 確認できませんでした。`code` は `local-grant-missing`、`checkout-identity`、`unsupported-checkout`、`git-exit`、`timeout` などの定型値です。 |

成功時の出力は `status`、観測した `headSha`、`dirty` のみです。ファイル名、差分、ファイル内容、Git の標準エラー出力は Hub に返しません。結果は端末証明書で認証された Runner の観測で、Hub の承認操作から独立しています。

対象は Runner 管理者が信頼するローカルの通常チェックアウトです。物理パスと `.git` ディレクトリを照合します。リンクされた worktree、別置きの Git 管理領域、サブモジュール、sparse checkout、変更検出を省略するインデックス設定、外部フィルターや Git 設定の include は対象外です。設定とチェックアウトを他のプロセスが変更していない状態で実行してください。確認中のファイル操作を止めるロックは取得しません。Git コマンドの合計時間は最大 5 秒で、出力にはコマンドごとに 1 MiB の上限があります。

## 架空リポジトリによる検証

Windows では登録済みの専用一時ルートを `$RegisteredTempRoot` に指定し、Git の実体を `$GitExe` に指定します。既存のリポジトリを検証先に指定する必要はありません。

```powershell
$env:HUB_GIT_TEST_ROOT = $RegisteredTempRoot
$env:HUB_GIT_TEST_EXE = $GitExe
& $Node --test apps/local-runner/git-preflight.test.mjs apps/local-runner/pilot.test.mjs
```

実 Git のテストは一時ルート内でリポジトリを初期化し、HEAD 一致・不一致、未追跡変更、他の論理リポジトリの拒否、Runner 側設定の欠落、Git の非ゼロ終了とタイムアウトを確認します。別のテストはメモリ上の証明書認証付き HTTPS で契約を確認します。`HUB_GIT_TEST_ROOT` と `HUB_GIT_TEST_EXE` が未設定の場合は実 Git のテストがスキップされます。
