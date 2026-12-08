# Windows x64 Runner の単体ビルド

Windows x64 上で `--build-sea` 対応の公式 Node.js 26 を使います。既に利用できる Node の実行ファイルを指定してください。追加の npm 依存はありません。生成物は `xpotato-runner.exe` です。リポジトリ外の既存ディレクトリに出力し、同名ファイルがある場合は失敗します。

```powershell
$Node26 = 'C:\path\to\node-v26-win-x64\node.exe'
$Scratch = 'C:\path\to\disposable-temp'
# $Scratch は事前に登録して用意した、リポジトリ外の使い捨て領域。
$Output = Join-Path $Scratch 'output'
New-Item -ItemType Directory -Path $Output -ErrorAction Stop | Out-Null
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

登録修正を使う場合は専用の Runner 設定を用意し、`url` に [Windows Hub の修正専用 mTLS リスナー](../README.md#windows-版で使えるレビュー機能)の `https://127.0.0.1:<port>` を指定します。既存の登録と対象リポジトリの Git grant が必要です。

設定 JSON の `registeredCorrection` に次を記入します。

| 項目 | 値 |
| --- | --- |
| `scope` | `runner`、`fingerprint`、`repoId`、`taskId`、`attemptId`、`repositoryId`、`prId`、`number`、`baseSha`、`headSha`、`file`、`expectedBytes`、`expectedSha256`。レビュー受付の対象と一致する値 |
| `checkout`、`git`、`temp` | 専用のクリーンなローカル Git checkout、固定のネイティブ Git exe、専用一時ディレクトリの絶対パス |
| `before`、`after` | 承認した変更前と変更後の全文。UTF-8・LF。完成時のバイト数と SHA-256 は `scope` の値に一致させる |
| `mxcConfirmed` | [既存の MXC 確認手順](../../../apps/local-runner/README.md#登録済み-runner-に修正を引き渡す契約の試験)を満たした場合だけ `true` |

`scope.attemptId` は `correction:<scopeId>` です。レビュー受付で対象の `scopeId` を確認してから設定します。リリース時刻と期限は Hub が決めます。専用設定では `gitPreflight` と `workspaceBudgetBytes` を省略します。通常作業の設定には `registeredCorrection` を指定しません。

登録連携を有効にした Hub を起動し、`& $Runner $Config watch` を前景で起動してから、レビュー受付で直接送出するか、運用者が解決済みの補足を送出します。Runner は起動時に読み込んだ 1 試行だけを承認し、固定のアダプターで修正して結果を Hub に返します。Hub は受理した結果を独立検証し、同じ試行のレビュー台帳に記録します。

通常の `node --test` でも、SEA の固定アセット一覧が Runner CLI の静的 import と再エクスポートの推移的な依存関係に過不足なく一致することを確認します。exe を指定した場合は、子プロセスの PATH を空にして `--help` に `workspace-inventory` が表示されることと、相対パスの設定や不正な試行 ID を終了コード `1` で拒否することを確認します。

Runner を停止し、状態 DB の更新が止まったことを確認してから、Hub の台帳にある試行 ID を `& $Runner $Config workspace-inventory $AttemptId` に渡します。Windows のパス属性の確認にはシステムの PowerShell が必要です。出力の読み方と診断できる範囲は [試行の作業フォルダーを確認する](../../../apps/local-runner/README.md#試行の作業フォルダーを確認する) を参照してください。

Runner の作業領域は、端末で用意した設定 JSON を `& $Runner $Config workspace-config` に渡して検証します。Windows の Hub 用インストーラーは Runner の設定や保存先を作成しません。容量判定と出力の読み方は [作業領域と容量を確認する](../../../apps/local-runner/README.md#作業領域と容量を確認する) を参照してください。

## 登録済みプロバイダーの状態を再照会する

配備済みの Windows x64 ユーザーが、既存のプロバイダー用 Hub を起動した状態で対象を一つ指定します。

```powershell
& $Runner provider-observe google-antigravity
& $Runner provider-observe anthropic
```

Runner は Windows の実行トークンと既知フォルダーを使い、`LocalApplicationData\Xpotato\hub` 内の既存の選択ファイル、`provider-authority\provider-launch.json`、`provider-authority\provider-runner.json` を保護付き reader で読み取ります。コマンドの入力はプロバイダー名だけです。同一の SQLite キュー ID、Runner・端末・論理プロファイル、証明書指紋と期限、ループバック mTLS の登録応答、現行の `provider-setup` と `provider-account-consent` がそろったときだけ照会に進みます。

対象は `provider-authority\provider-bootstrap\<provider>\<version>` のカタログ固定版です。検証済みの `agy.exe` には `usage --json`、`claude.exe` には `auth status` を実行します。標準出力は Hub が観測を受領したときの `{"recorded":true}` だけです。管理画面には正規化した導入・認証状態が表示されます。承認・登録の欠落や失効、ACL・実行ファイルの検証失敗では照会を停止します。受領できなければ終了コードは `1` です。

既存の配備に追加する手順は、承認済み配備元による **`provider-authority\provider-runner.json` の原子的な公開**です。対象 Windows ユーザーとして `node scripts/distribution/windows/write-provider-runner-references.mjs` に、次の形式の UTF-8 JSON を標準入力から渡します。

```json
{
  "schemaVersion": 1,
  "url": "https://127.0.0.1:4318",
  "caFile": "C:\\Provisioned\\runner-tls\\ca.pem",
  "certFile": "C:\\Provisioned\\runner-tls\\runner.pem",
  "keyFile": "C:\\Provisioned\\runner-tls\\runner-key.pem"
}
```

URL は既存のプロバイダー用 Hub mTLS オリジン、3 パスは既存の CA・Runner 証明書・秘密鍵を指します。ライターは固定ローカルパス、所有者・DACL、証明書と鍵の組、保護済み起動レコード、既存キューの有効な登録を確認し、成功時に参照だけを UTF-8 で返します。配備元は終了コード `0` の出力を、所有者 SID の保護 DACL が付いた固定ファイルとして公開します。親階層は既存の [Windows 配備条件](../README.md#配備元と起動側の境界) を満たし、キュー・TLS ファイルと直上ディレクトリは所有者 SID の保護 DACL を持ち、秘密鍵の許可 ACE は所有者・SYSTEM・Administrators に限ります。ライターと Runner は既存ファイルを読み取り、証明書や鍵を新規作成しません。

登録済み一時領域で行う上記の `sea.test.mjs` は、製品 exe の不正引数拒否と、照会呼び出しを合成した SEA のディスパッチを確認します。合成 mTLS を通す照会経路と配備参照の検証は `node --test apps/codex-auth-preview/provider-registered-launch.test.mjs apps/local-runner/provider-observe-windows.test.mjs` で確認できます。

同じ exe で Git 事前確認、算術タスク、作業フォルダーの点検を検証するには、ビルドした後に次を実行します。Git と OpenSSL は既存の実行ファイルの絶対パスを指定します。

```powershell
$Git = 'C:\Program Files\Git\mingw64\bin\git.exe'
$OpenSSL = 'C:\Program Files\Git\mingw64\bin\openssl.exe'
& $Node26 scripts/distribution/runner/sea-native-smoke.mjs $env:RUNNER_SEA_TEST_EXE $Git $OpenSSL $Scratch
if ($LASTEXITCODE -ne 0) { throw 'Runner の Git・算術・作業フォルダー点検のスモークに失敗' }
```

スモークは `127.0.0.1` の空きポートで Hub の HTTPS サーバーを起動します。使い捨ての SQLite 台帳、当日限りのテスト用証明書、架空の linked worktree を用意し、PATH を空にした Runner exe で登録・実行・結果返却を確認します。Git 事前確認では固定パスの実 Git を起動し、Hub に記録された HEAD と、作業ツリー・Git 管理ファイルの検査前後の内容と更新時刻を照合します。算術では Codex の代わりに、標準入力の架空課題 `17, 25` を確認して JSONL で `42` を返すテスト専用 exe を使います。実行時に使うファイルはすべて `$Scratch` の下に生成し、Git と算術の検証用ディレクトリはヘルパーの終了時に削除します。

登録修正の配布経路も、同じ登録済み一時領域で次のように検証できます。

```powershell
$env:HUB_GIT_TEST_EXE = $Git
$env:HUB_OPENSSL_TEST_EXE = $OpenSSL
& $Node26 --test scripts/distribution/registered-review.test.mjs
```

この試験は、GitHub の応答だけを合成するテスト用 Hub exe、ビルド済み Runner exe、模擬エディター exe、架空の Git checkout と mTLS 証明書を使います。Runner の監視開始後に直接送出と解決済み補足の送出をそれぞれ行い、手動操作なしで完了レシートが残ることを確認します。未解決の補足、認可・スコープ不一致、PR 観測の一時停止と復旧も検証します。実 Codex と MXC の受入試験は別途行います。

算術の結果を Hub が受領し `run` が終了した後、同じ試行 ID で `workspace-inventory` を呼び出します。作業フォルダーが `residual-unverified`、ローカルの試行記録が `no-attempt-record` と報告され、ファイルの内容と更新時刻が変わらないことを確認します。取得可能な架空の登録修正を台帳に置いた場合は、配布 exe の `run` が `idle` を返し、試行が未開始のままで作業フォルダーも増えないことを確認します。状態 DB と同名の `-journal` 補助ファイルを置いた場合は終了コード `1` と固定のエラーを確認します。

`watch` の前景停止を実機で確認する場合は、専用の Windows コンソールと使い捨て Hub を使います。合成算術を 1 件だけ割り当て、Hub の開始受領と結果 `42` を照合します。その後、専用コンソールで Ctrl+C を押して `{"state":"stopped"}` と終了コード `0` を確認します。

既存 Runner の合成証明書によるインメモリ HTTPS テストは、既に利用できる OpenSSL の exe を `$env:HUB_PILOT_OPENSSL` に指定して実行できます。

```powershell
& $Node26 --test --test-name-pattern 'pilot HTTPS flow' apps/local-runner/pilot.test.mjs
```

通常はビルド終了時と CLI の読み込み直後に一時ソースを削除します。強制終了や削除エラー後はプロセスの終了を確認し、今回の使い捨て領域に残った `runner-sea-build-*` または `runner-sea-run-*` の該当ディレクトリだけを確認して削除します。検証が終わったら、不要になった exe と検証用ディレクトリを削除します。`watch` が `start-uncertain` で終了コード `2` を返した場合は状態ディレクトリを保全し、再実行前に既存の復旧手順を確認してください。

## Windows Runner の待機時リソース計測

Windows 上の PowerShell 7 で、既に稼働している `xpotato-runner.exe` の PID を指定します。計測対象は指定したプロセス 1 個です。子プロセス、設定ファイル、認証情報、Hub への接続は参照しません。各サンプルの取得時に、同じ Windows プロセスハンドルで実行ファイルの絶対パスと起動時刻を照合し、読み取りの前後で終了を確認します。管理者権限への昇格は不要です。

### 事前確認と実行

- **正常待機**。登録済み Runner の `watch` が稼働し、通常の接続とポーリングが続いていて、保留中・実行中の割り当てがないことを既存の運用表示で確認します。計測中に割り当て、切断、再接続が発生した回は待機時の基準判定から外します。計測スクリプト自身はこれらの状態を判定しません。
- **再接続**。同じプロセスが切断中に再試行している場合や、通常の運用で生じる切断からの回復を観測する場合は `reconnect` を指定します。運用側で確認した切断・回復の UTC 時刻を計測結果と一緒に記録します。計測のために接続や Runner を操作する必要はありません。

PID と実行ファイルのパスは対象 Runner の起動記録やタスク マネージャーで確認してください。起動時刻は以下のように一度だけ取得し、計測が終わるまで同じ値を渡します。

```powershell
Import-Module ./scripts/distribution/runner/measure-idle.psm1
$runnerPid = 12345
$runnerExe = 'C:\path\to\xpotato-runner.exe'
$runnerStart = [datetimeoffset](Get-Process -Id $runnerPid -ErrorAction Stop).StartTime
```

目的に合うコマンドを 1 つ実行します。正常待機の基準計測は既定で 30 分、5 秒間隔です。

```powershell
Measure-RunnerIdle -RunnerPid $runnerPid -RunnerExecutablePath $runnerExe `
    -RunnerStartTime $runnerStart -MeasurementKind healthy-idle
```

再接続を観測する場合も既定では 30 分、5 秒間隔です。

```powershell
Measure-RunnerIdle -RunnerPid $runnerPid -RunnerExecutablePath $runnerExe `
    -RunnerStartTime $runnerStart -MeasurementKind reconnect
```

読み取りと出力だけを確認する場合は 5 秒、1 秒間隔で実行します。

```powershell
Measure-RunnerIdle -RunnerPid $runnerPid -RunnerExecutablePath $runnerExe `
    -RunnerStartTime $runnerStart -MeasurementKind smoke -DurationSeconds 5 -IntervalSeconds 1
```

### 結果の読み方

- 標準出力に JSON を 1 件返します。`startedUtc` と `endedUtc` は計測処理の開始・終了時刻です。`measured.elapsedSeconds` は最初と最後の有効サンプル間の単調時計による経過時間です。CPU はその間のプロセス CPU 時間（ユーザー + カーネル）の増分を経過時間で割った値で、論理 1 コアの全使用を 100% とします。
- Working Set の p95 はバイト単位で、値を昇順に並べたときの `ceil(0.95 × 件数)` 番目です。Private Bytes も取得できたサンプルから同じ方法で求め、利用できた件数を併記します。計測時間は 1–1800 秒、間隔は 1–60 秒です。遅延で過ぎた採取時刻は飛ばします。開始・終了を含め最大 1801 サンプルで、JSON には個別サンプルを含めません。
- 正常待機の過去の比較目標は **Working Set p95 50 MiB 以下、平均 CPU 0.5% 以下**です。`baselineTarget` が比較目標、`measured` が観測値です。`baselineTarget.met` は正常待機として指定された 30 分が完了し、予定件数を取得できた場合のみ従来どおり判定します。短時間スモーク、再接続、欠測・中断時は `null` です。長時間検証とリリース判断の位置づけは [Windows Runner の長時間安定性検証](stability.md) を参照してください。
- `completed` は指定時間の取得完了です。`process-missing` は初回の PID 不在、`process-exited` は対象の終了、`process-restarted` は PID の起動時刻が指定と異なる状態、`executable-mismatch` は実行ファイルのパス不一致です。別 PID での再起動は自動追跡しません。`query-failed` には Win32 エラー番号が付きます。`invalid-counters` と `sample-limit` は計測異常です。結果の利用前に `status` を確認してください。
- 対話コンソールでは **Q** または **Ctrl+C** で `interrupted` と有効サンプル分の集計を返します。ホストによる強制終了やリダイレクト実行の強制中断では JSON が残らない場合があります。

### 計測器のスモーク

```powershell
pwsh -NoProfile -NonInteractive -File ./scripts/distribution/runner/measure-idle.test.ps1
```

集計、サンプル上限、終了と中断、PID と実行ファイルの照合を検証します。Windows の実測スモークにはテストを実行している PowerShell プロセスを使い、2 秒間の JSON を出力します。Runner の待機性能を確認するには、登録済み Runner で別途 30 分計測します。

### ホスト上での非対話計測と結果の回収

標準出力を回収できなかった場合は、既存のローカルディレクトリの下に実行ごとの新しいパスを指定し、同じ条件で再計測します。`-EvidenceDirectory` を指定すると、そのパスを計測器が作成します。既存のパスへの追記や上書きは拒否します。同じオプションは対話時の `Measure-RunnerIdle` にも指定でき、標準出力の JSON は従来どおりです。

LLM-01 の Windows ホスト上で、登録済みの専用パイロット Runner が正常待機していることを確認します。以下は PTY やリモート実行ツールのジョブを経由せず、ホストの PowerShell 7 で実行します。Runner は起動済みのものを使用し、計測器だけを独立した非表示プロセスとして起動します。`$evidenceParent` にはリポジトリ外に用意した既存のローカルディレクトリを指定してください。

```powershell
$repo = 'C:\path\to\Xpotato-Hub'
$runnerPid = 12345
$runnerExe = 'C:\path\to\xpotato-runner.exe'
$evidenceParent = 'C:\path\to\existing-measurements'

$runnerStart = (Get-Process -Id $runnerPid -ErrorAction Stop).StartTime.ToUniversalTime().ToString('o')
$script = Join-Path $repo 'scripts\distribution\runner\measure-idle.ps1'
$run = Join-Path $evidenceParent ("healthy-idle-" + [guid]::NewGuid().ToString('N'))
$pwsh = (Get-Process -Id $PID -ErrorAction Stop).Path
$measurement = Start-Process -FilePath $pwsh -WindowStyle Hidden -PassThru -WorkingDirectory $evidenceParent `
    -ArgumentList @('-NoLogo', '-NoProfile', '-NonInteractive', '-File', ('"' + $script + '"'),
        '-RunnerPid', $runnerPid, '-RunnerExecutablePath', ('"' + $runnerExe + '"'),
        '-RunnerStartTime', $runnerStart, '-MeasurementKind', 'healthy-idle',
        '-DurationSeconds', '1800', '-IntervalSeconds', '5', '-EvidenceDirectory', ('"' + $run + '"'))
[pscustomobject]@{ MeasurementPid = $measurement.Id; EvidenceDirectory = $run }
```

表示された計測 PID とディレクトリはホスト内で控えます。別の PowerShell 7 セッションから次のコマンドで回収できます。`$repo` と `$run` を控えた絶対パスで設定してください。

```powershell
Import-Module (Join-Path $repo 'scripts\distribution\runner\measure-idle.psm1')
Read-RunnerIdleEvidence -EvidenceDirectory $run | ConvertTo-Json -Depth 4
```

- `progress.jsonl` は開始時と有効サンプルごとに 1 行を書き、ファイルをディスクへフラッシュします。最大 1802 行です。最後の改行までを読み取り、末尾の書きかけの行は除外します。集計の確定前は `incomplete` として最後の有効サンプル件数と経過秒数を返します。開始記録では 0 件・経過秒数 `null` です。計測プロセスが終了済みで `incomplete` なら、確定前に中断しています。記録が 1 行も読めなければ `missing` です。
- `result.json` は集計を同じディレクトリの `result.json.tmp` に書いてフラッシュし、名前を一度に変更して確定します。回収時は `result.json` を優先します。計測プロセス終了後に `.tmp` だけが残った場合は進捗を回収します。通常の中断や対象 PID 不在で集計まで進んだ場合は、確定ファイルに `interrupted` や `process-missing` が残ります。
- 5 秒間隔の 30 分を待機基準に使うには、`result.json` の `status` が `completed`、`measured.elapsedSeconds` が 1800 以上、`sampleCount` が 361 であることを確認し、`baselineTarget.met` を読みます。計測中の接続と割り当ての状態は運用表示で確認します。
- 共有用の `progress.jsonl` と `result.json` に PID、実行ファイルや設定のパス、認証情報、環境変数は記録しません。

保存と回収の回帰テストを含めるには、既存の空のテスト専用ディレクトリを渡します。合成データで 30 分相当の件数、早期中断、異常終了、書きかけの末尾、既存の結果を保護する動作を確認します。

```powershell
pwsh -NoProfile -NonInteractive -File ./scripts/distribution/runner/measure-idle.test.ps1 `
    -EvidenceTestRoot 'C:\path\to\existing-test-scratch'
```
