# Windows x64 Runner の単体ビルド

Windows x64 上で `--build-sea` 対応の公式 Node.js 26 を使います。既に利用できる Node の実行ファイルを指定してください。追加の npm 依存はありません。生成物は `xpotato-runner.exe` です。リポジトリ外の既存ディレクトリに出力し、同名ファイルがある場合は失敗します。

```powershell
$Node26 = 'C:\path\to\node-v26-win-x64\node.exe'
$Output = 'C:\path\to\disposable-output'
$Scratch = 'C:\path\to\disposable-temp'
# $Output と $Scratch は事前に用意した、リポジトリ外の使い捨て領域。
# 以下は検証専用の PowerShell セッションで実行する。
$env:TEMP = $Scratch
$env:TMP = $Scratch
& $Node26 scripts/distribution/runner/build.mjs $Output
if ($LASTEXITCODE -ne 0) { throw 'Runner のビルドに失敗' }
$env:RUNNER_SEA_TEST_EXE = Join-Path $Output 'xpotato-runner.exe'
& $Node26 --test scripts/distribution/runner/sea.test.mjs
if ($LASTEXITCODE -ne 0) { throw 'Runner の実行ファイル検証に失敗' }
```

実行端末では Node.js は不要です。前景で `& $Runner --help`、または `& $Runner $Config status` のように、`$Runner` に exe、`$Config` に Runner 設定 JSON の絶対パスを指定します。接続先 HTTPS オリジン、CA、端末証明書と秘密鍵は既存の [Runner パイロット手順](../../../apps/local-runner/README.md) に従います。`run` と `watch` には既存設定で指定した別途用意済みの `codex.exe`、専用の Codex ホーム、ジョブ用ワークスペース、Runner 状態ディレクトリが必要です。招待は `join` の標準入力に渡します。

スモークテストは子プロセスの PATH を空にし、`--help` が終了コード `0`、相対パスの設定が `1` になることを確認します。既存 Runner の合成証明書によるインメモリ HTTPS テストは、既に利用できる OpenSSL の exe を `$env:HUB_PILOT_OPENSSL` に指定して実行できます。

```powershell
& $Node26 --test --test-name-pattern 'pilot HTTPS flow' apps/local-runner/pilot.test.mjs
```

通常はビルド終了時と CLI の読み込み直後に一時ソースを削除します。強制終了や削除エラー後はプロセスの終了を確認し、今回の使い捨て領域に残った `runner-sea-build-*` または `runner-sea-run-*` の該当ディレクトリだけを確認して削除します。検証が終わったら、不要になった exe と検証用ディレクトリを削除します。`watch` が `start-uncertain` で終了コード `2` を返した場合は状態ディレクトリを保全し、再実行前に既存の復旧手順を確認してください。
