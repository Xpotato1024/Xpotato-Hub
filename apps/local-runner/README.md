# Xpotato-Hub ローカル Runner パイロット

LLM-01 上の試験用 Hub に、LLM-01 と WS-01 の Runner を別々の端末証明書で登録します。基本プロファイル `pilot-codex-sum-v1` では、各 Runner が隔離した空の作業ディレクトリで Codex CLI の GPT-6.2 Sol を一度起動し、架空の整数の合計を同じ Hub に返します。開発支援用の `local-git-preflight-v1` を使う場合は、[Runner の Git 事前確認](../../docs/runbooks/local-runner-git-preflight.md) に従って Hub と Runner の両方で対象を設定します。

試験用 Hub は専用 SQLite と `/runner/v1/` の HTTPS ポートを使います。管理 CLI は LLM-01 上で SQLite に直接アクセスするため、保存先は信頼済み OS ユーザーだけが読み書きできる場所に作ります。既存 Hub の localhost 編集、Tailscale 閲覧、MCP、業務台帳とは独立して起動します。

## 1. 各端末に試験用の保存先を作る

PowerShell 7 で実行します。LLM-01 の Hub は Node 24 を使い、Runner は Node 22.17 以降を使います。各端末でこのチェックアウトのパスを `$Repo` に、Git for Windows の OpenSSL の実際のパスを `$OpenSSL` に指定します。

```powershell
$Repo = 'C:\path\to\Xpotato-Hub'
$OpenSSL = 'C:\Program Files\Git\mingw64\bin\openssl.exe'
$Node = (Get-Command node.exe -ErrorAction Stop).Source
$Hub = Join-Path $Repo 'apps/local-runner/hub.mjs'
$Runner = Join-Path $Repo 'apps/local-runner/cli.mjs'
$Base = Join-Path $env:LOCALAPPDATA "Xpotato-Hub-pilot-$([guid]::NewGuid())"
$null = New-Item -ItemType Directory -Path $Base -ErrorAction Stop
$Sid = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
icacls.exe $Base /inheritance:r /grant:r "*${Sid}:(OI)(CI)F"
if ($LASTEXITCODE -ne 0) { throw '試験ディレクトリの ACL 設定に失敗' }
$null = New-Item -ItemType Directory -Path @(
  (Join-Path $Base 'runner'), (Join-Path $Base 'jobs'), (Join-Path $Base 'codex')
)
$Base
```

以降、追加の PowerShell ウィンドウを開く場合は、同じ `$Base`、`$Repo`、`$Node`、`$Hub`、`$Runner` を設定します。

## 2. LLM-01 で試験用 Hub を起動する

既存の IP SAN 付きサーバー証明書と秘密鍵を PEM 形式のまま指定します。バインド先は Hub ホストの Tailnet IPv4 です。以下の例では `$HubIp` に実際のアドレスを設定します。単一端末で試す場合は `127.0.0.1` を指定し、同じ IP を SAN に含む試験用証明書を使います。空いているポートを指定します。ポート `0` を指定すると、OS が選んだポートを起動時に表示します。

```powershell
$Db = Join-Path $Base 'hub.sqlite'
$ServerKey = 'C:\path\outside-repo\hub-server.key.pem'
$ServerCert = 'C:\path\outside-repo\hub-server.cert.pem'
& $Node $Hub $Db init
& $Node $Hub $Db serve $HubIp 48443 $ServerKey $ServerCert
```

ループバック用の自己署名証明書が必要な場合は、`$ServerKey` と `$ServerCert` を `$Base` 配下の新しいファイルに設定し、次を実行します。OS の信頼ストアへの追加は不要です。

```powershell
& $OpenSSL req -x509 -newkey ec -pkeyopt ec_paramgen_curve:P-256 -noenc -days 2 `
  -subj '/CN=Xpotato-Hub-local-pilot' -addext 'subjectAltName=IP:127.0.0.1' `
  -addext 'extendedKeyUsage=serverAuth' -keyout $ServerKey -out $ServerCert
```

## 3. 各 Runner を登録して承認する

両端末の `$Base\runner\hub-ca.pem` に、別経路で確認したサーバー証明書（自己署名の場合）またはその発行元 CA の PEM を置きます。転送するのは公開証明書のみです。

端末ごとに異なる鍵を生成します。LLM-01 では `$Name = 'llm-01'`、WS-01 では `$Name = 'ws-01'` とします。LLM-01 では npm パッケージの `vendor` 以下にある実体の `codex.exe`、WS-01 ではインストール済み WindowsApps 版の `codex.exe` の絶対パスを指定します。`Get-Command codex.exe -All` で候補を確認できます。

```powershell
$State = Join-Path $Base 'runner'
$ClientKey = Join-Path $State 'client.key.pem'
$ClientCert = Join-Path $State 'client.cert.pem'
& $OpenSSL req -x509 -newkey ec -pkeyopt ec_paramgen_curve:P-256 -noenc -days 2 `
  -subj "/CN=$Name" -addext 'keyUsage=digitalSignature' -addext 'extendedKeyUsage=clientAuth' `
  -keyout $ClientKey -out $ClientCert
if ($LASTEXITCODE -ne 0) { throw '端末証明書の生成に失敗' }
$Codex = 'C:\path\to\codex.exe'
$Config = Join-Path $State 'runner.json'
$Settings = @{
  url = "https://${HubIp}:48443"
  caFile = (Join-Path $State 'hub-ca.pem')
  certFile = $ClientCert
  keyFile = $ClientKey
  executable = $Codex
  codexHome = (Join-Path $Base 'codex')
  workspaceRoot = (Join-Path $Base 'jobs')
  stateDir = $State
} | ConvertTo-Json
[IO.File]::WriteAllText($Config, $Settings)
$env:CODEX_HOME = Join-Path $Base 'codex'
$env:RUST_LOG = 'error'
& $Codex --version
& $Codex login
& $Node $Runner $Config fingerprint
```

実行前に [作業領域と容量を確認する](#作業領域と容量を確認する) の手順で端末ごとの設定を検証します。

両端末で専用の Codex ホームに対話ログインします。各端末で表示された指紋を、次の承認操作で照合します。

LLM-01 の管理用ウィンドウで別々の招待を発行します。招待は 10 分で期限切れになります。変数の `.token` を対象者だけが読める経路で対象端末に渡します。

```powershell
$Db = Join-Path $Base 'hub.sqlite'
$InviteLlm = & $Node $Hub $Db invite llm-01 | ConvertFrom-Json
$InviteWs = & $Node $Hub $Db invite ws-01 | ConvertFrom-Json
```

Runner 側で招待を標準入力へ渡します。秘密をコマンド引数・履歴・ログに入れないよう、入力は非表示です。

```powershell
$Invite = Read-Host 'この端末の招待コード' -AsSecureString
ConvertFrom-SecureString $Invite -AsPlainText | & $Node $Runner $Config join
Remove-Variable Invite
& $Node $Runner $Config status
```

`pending` を確認します。LLM-01 の管理側で `inspect` の指紋と各端末の表示を照合してから、端末ごとの指紋を貼り付けて承認します。

```powershell
& $Node $Hub $Db inspect
& $Node $Hub $Db approve llm-01 (Read-Host 'LLM-01 の照合済み指紋')
& $Node $Hub $Db approve ws-01 (Read-Host 'WS-01 の照合済み指紋')
Remove-Variable InviteLlm, InviteWs
```

### 作業領域と容量を確認する

Runner 設定 JSON の `workspaceRoot` に、この端末で算術ジョブ専用に確保した既存フォルダーの絶対パスを指定します。Windows では固定ローカルドライブの実パスを使用してください。ドライブのルート、リンクや再解析ポイントを通るパス、Git チェックアウト内の場所は拒否されます。`stateDir` と `codexHome` は互いに独立させ、`workspaceRoot` とも親子関係を持たせないでください。設定、証明書、鍵、実行ファイル、許可済みの Git 作業ツリーと共通 Git ディレクトリも作業領域から分離します。親ディレクトリを含め、信頼済みのローカルユーザーだけが書き換えられる場所を選んでください。

任意の `workspaceBudgetBytes` は、算術ジョブの開始を許可するために必要な空き容量です。0 以上の安全な整数をバイト単位で指定します。たとえば PowerShell の設定例の `$Settings` に渡すハッシュテーブルへ `workspaceBudgetBytes = 4GB` を加えると、開始時に 4 GiB 以上の空きが必要になります。省略した既存設定では空き容量の条件は適用されません。

```powershell
& $Node $Runner $Config workspace-config
# 単体ビルドを使う場合は & $Runner $Config workspace-config
```

この端末内の診断では `workspaceRoot`、`configuredBudgetBytes`（未設定は `null`）、OS から取得したボリューム全体の `volumeCapacityBytes` と実行ユーザーが利用可能な `volumeAvailableBytes` を表示します。`effectiveBudgetBytes` は設定値と空き容量の小さい方、未設定時は空き容量です。設定値を満たしているかは `budgetSatisfied` で確認します。容量不足は診断 JSON と終了コード 1、設定やパスの不備と容量の取得失敗はエラーと終了コード 1 で示します。診断は読み取り専用で、書き込み権限は実際の試行フォルダーの作成時に OS が判定します。出力には端末内の実パスが含まれるため、Hub、通常画面、Tailnet には送られません。

`run` と `watch` は算術の割り当てを検証した後、Hub に開始を要求する前と、開始許可を受けて試行フォルダーを作る直前に条件を確認します。開始要求前に空き容量が不足すると、Runner の標準出力に `state: "waiting-for-workspace-capacity"` と `workId` を含むローカル JSON を出力します。この時点では開始要求、開始意図の記録、試行フォルダーの作成は行いません。`run` は終了コード 1 で終了します。`watch` は次の照会までの `delayMs` も出力し、待機間隔を 1 秒から倍増して最大 10 秒にします。

`watch` は待機のたびに Hub に割り当てを照会し、有効な割り当てについて空き容量を再判定します。期限切れや取り消しで Hub が返さなくなった割り当ては開始しません。設定やパスの不備、容量の取得失敗、Hub の認可拒否はエラーとして扱います。開始許可を受けた後に条件を満たさなくなった場合は `launch-failed` を返します。作業フォルダーは `workspaceRoot` 直下に試行ごとに新規作成し、既存フォルダーは保持します。Git 事前確認は別のローカル許可設定に従い、算術用のフォルダーを使いません。

容量は共有ボリュームの観測値です。開始判定後も他のプロセスが空きを消費できます。この設定は容量を予約せず、実行中の書き込み量や OS のクォータを変更しません。Hub の `workspaceStorageLimitBytes` は [端末画面の表示用設定](../../docs/runbooks/runner-management.md) です。

## 4. 2 件を実行して返却する

LLM-01 の管理側で割り当てます。課題 ID は試験 Hub ごとに一意で、同じ宛先と入力での再送は同じ割り当てを返します。端末ごとに未完了の割り当ては一件です。

```powershell
& $Node $Hub $Db dispatch llm-01 sum-llm '17, 25'
& $Node $Hub $Db dispatch ws-01 sum-ws '101, -9, 8'
```

LLM-01 と WS-01 の Runner 側でそれぞれ一回実行します。

```powershell
& $Node $Runner $Config status
& $Node $Runner $Config run
```

Hub 側の `& $Node $Hub $Db inspect` で、両端末の割り当ての受領、`startedAt`、`completedAt`、`result` を確認します。期待値は `sum-llm` が 42、`sum-ws` が 100 です。`startedAt` は Hub が起動を許可した時刻です。子プロセスの起動成功は返却結果と合わせて確認します。Codex の標準出力から数値だけを検証して提出します。外部に送る入力は、この試験の架空データに限ります。

返却が通信エラーになったら、同じ設定と同じ状態ディレクトリのまま `run` を実行します。Runner は保存済みの結果を先に再送します。`start-uncertain` は、開始要求を送る段階に達し、返却できる結果が Runner に残っていない状態です。Hub の `startedAt` が空欄の場合もあります。Runner、作業ディレクトリ、Hub の台帳を確認し、状態ディレクトリを保持します。該当する割り当ては前景監視を起動し直しても自動で再実行されません。管理側で `revoke <runner>` を実行すると、次の API 操作から拒否されます。すでに起動したプロセスの停止は端末側で確認します。期限切れ・失効後の再登録には、新しい端末名と鍵を使います。

終了時は試験用 Hub を Ctrl+C で停止し、両端末の Runner が終了したことを確認します。保存した証跡が不要になったら、各端末で今回の `$Base` の絶対パスを確認してから試験用ファイルを削除します。

### 開始が不確かな割り当てを閉じる

Hub の配信プロセス、ローカル管理 CLI、対象 Runner をこの手順に対応した版へ揃えてから実施します。

1. Hub の `inspect` から対象行の `runner`、`workId`、`attemptId` を控えます。対象 Runner の `watch` や `run` を停止し、端末の実行記録と該当試行の作業ディレクトリを照合します。子プロセスが起動していた場合は、端末側で停止させて終了を確認します。
2. 子プロセスが一度も起動していないことを確認できたら `not-started-confirmed`、起動していて終了を確認できたら `stopped-confirmed` を指定します。タイムアウト、応答やハートビートの欠落、`startedAt` の空欄だけでは判断できません。判断できなければ割り当てを保留します。
3. Hub 管理端末のローカル CLI で、確認した三つの ID と、確認根拠を示す短い一行を指定します。文書本文、資格情報、個人情報を理由に含めないでください。

```powershell
& $Node $Hub $Db inspect
& $Node $Hub $Db reconcile $RunnerId $WorkId $AttemptId $Disposition $Reason
& $Node $Hub $Db inspect
```

`inspect` の `reconciliation` に終了状態 `reconciled`、処置、理由、照合時刻が記録され、元の割り当てと開始時刻も残ります。同じ処置を繰り返すと最初の記録が返ります。作業を引き続き投入する場合は、新しい作業 ID を指定して手動で割り当てます。Runner に残った旧試行の結果は、同じ作業 ID・試行 ID の終了受領を Hub が返した時点で送信待ちから外れます。

### 試行の作業フォルダーを確認する

```powershell
& $Node $Runner $Config workspace-inventory $AttemptId
```

試行を実行した端末で、当時と同じ信頼済み Runner 設定とローカルディスクを使います。Hub の台帳で確認した `attemptId`（小文字の UUID）を一件指定します。設定した Hub の HTTPS origin、端末証明書の指紋、CA から既存の状態 DB 名を求め、`workspaceRoot` 直下の同じ ID のフォルダーを確認します。`workspaceRoot`、`stateDir`、`codexHome` は互いに独立したディレクトリを指定してください。同じ場所や親子関係にある場所、パスの別名、リンク、Windows の再解析ポイントを拒否します。Windows では属性確認のために固定のローカル PowerShell コマンドを使います。

Runner の状態 DB の更新が止まったことを確認してから実行してください。WAL 形式、状態 DB と同名の `-wal`、`-shm`、`-journal` 補助ファイル、確認中の変更を検出した場合はエラーで終了します。補助ファイルだけが残っている場合も確認できません。診断は SQLite の書き込みや復旧を伴わない読み取り専用の immutable モードを使います。SQLite のロックを取らないため、確認と読み取りの間に補助ファイルが一時的に作られて消えると検出できないことがあります。並行更新中の結果に一貫性の保証はありません。

| 出力 | 読み方 |
| --- | --- |
| `journal: start-intent`、`execution: active-or-uncertain` | 開始要求を送れる段階に達しています。ワーカーが稼働中か、開始前に止まったかは分かりません。 |
| `journal: result-pending` | ローカルに送信待ちの結果があります。受領後に開始記録と送信待ち結果は消えます。 |
| `journal: missing`、`no-attempt-record` | それぞれ状態 DB が見つからない場合と、DB に指定の試行記録が見つからない場合です。 |
| `attemptEvidence: arithmetic-result` | 算術ワーカーの実行経路を示す送信待ち結果があります。フォルダーの存在は `workspace` で確認できます。 |
| `workspace: residual-unverified`、`present-unverified` | フォルダーは存在します。試行記録の欠落、または算術実行の根拠不足により、内容と由来は未確認です。 |
| `workspace: missing` | 設定上の場所ではフォルダーを観測できませんでした。 |
| `git.verification: unsupported` | Runner が作成した Git チェックアウトを示す所有記録がありません。無視・未追跡ファイル、detached HEAD、未公開のコミットやファイルは未確認です。`git-preflight` の `matched` は無視対象を含みません。 |
| `handoff: unproven` | ローカル記録では成果物の引き継ぎを確認できません。Hub の受領記録が表すのは試行結果の受領で、未公開ファイルの内容は含まれません。 |

既存の状態 DB にはフォルダーの識別子がないため、同名の通常フォルダーへの置き換えは判別できません。CLI が調べるのは候補フォルダー自体の属性までです。第三者が置き換えられるパスは診断の対象外です。作業の終了、引き継ぎ、保存状況は端末と Hub の証跡で別途照合してください。CLI はローカル標準出力に ID と状態だけを出し、Hub への通信、結果の再送、ファイルの変更は行いません。

## 5. 前景で割り当てを待つ

LLM-01 と WS-01 の各端末で、承認済みの同じ設定ファイルと状態ディレクトリを使って手動で起動します。

```powershell
& $Node $Runner $Config watch
```

空き時間は 1、2、4、8、10 秒間隔で取得し、以降は 10 秒間隔です。再試行可能な通信エラーは 2 秒から最大 30 秒まで間隔を延ばします。確定した認可エラーや不正な割り当てで停止します。開始許可が確認できない場合は `start-uncertain` を表示し、終了コード 2 で停止します。

Ctrl+C で新規取得を停止します。通信中は応答またはタイムアウトを待ちます。実行中の Codex 子プロセスには終了を要求し、終了を待ってから結果を保存・返却します。返却の受領が確認できない場合は、次の起動時に保存済みの結果を再送します。

実機スモークでは、両端末で `watch` を起動してから、LLM-01 の管理側で第 4 節と同じ合成データを新しい課題 ID で投入します。台帳で各宛先の `startedAt` と `completedAt`、結果 42 と 100 を確認します。両端末をアイドル状態にして Ctrl+C を押し、プロンプトに戻ることを確認します。処理中の Ctrl+C も確認する場合は別の合成課題を使い、台帳で一度だけ完了したことを確認します。中止が処理完了より先なら結果は `worker-failed` です。

## 定期実行

既存の算術 Runner に固定間隔で割り当てる場合は、[ローカル定期実行の試験手順](../../docs/runbooks/local-runner-schedule.md)を参照してください。試験用 Hub の起動時に明示的に有効化します。

## 文書レビューの Hub 側検証

`local-document-review-v1` は、固定スコープ `local-pilot / document-review / inline-text` の文書レビューです。現時点では Hub と試験用の処理関数で契約を検証できます。前景 Runner CLI から GPT-6.2 Sol を呼ぶには、モデル側のツールを無効化する実行経路の確認が必要です。実文書の投入は保留してください。

試験専用の Hub で、承認済み端末の照合済み指紋を指定し、付属の架空文書だけを投入できます。未完了の文書レビューも端末ごとに一件です。処理関数を接続していない試験ではこの割り当てが未完了のままになるため、算術のスモークとは別の試験用 DB を使います。

```powershell
& $Node $Hub $Db approve-review llm-01 (Read-Host 'LLM-01 の照合済み指紋')
$Sample = Join-Path $Repo 'apps/local-runner/review-fixture.md'
& $Node $Hub $Db dispatch-review llm-01 review-llm $Sample
& $Node $Hub $Db inspect
```

選択できる入力は、管理端末のローカルディスクにある UTF-8 の `.md`、`.txt` ファイル一つです。サイズは 8 KiB 以下、300 行までです。端末に保存済みの通常ファイルを選び、ネットワークドライブや同期サービスのオンライン専用ファイルは避けます。Hub は内容、サイズ、SHA-256、形式バージョンを試験 DB に保存します。`inspect` で表示する入力情報は形式バージョン、サイズ、SHA-256 です。レビュー結果は最大 5 件の行番号と指摘コードで、前提不足、手順の曖昧さ、参照先の不明確さ、完了条件の不足を示します。

割り当てを照合で閉じた後も、文書スナップショットの原文は SQLite に残ります。実データを投入する前に、原文と DB のコピー・バックアップの保存期間、アクセス範囲、廃棄方法を別途確定し、検証する必要があります。

## 登録済み Runner に修正を引き渡す契約の試験

`registered-text-correction-v1` は、試験コードが明示的に有効化した IPv4 ループバックの mTLS リスナーを使います。管理側の `releaseCorrection` で、登録済み Runner の名前と証明書指紋、Git grant、リポジトリ、PR、レビュー試行と完全な HEAD、ルート直下の `.txt` 一件、承認済みバイト数と SHA-256 を紐付けます。開始期限はリリースから最大 5 分です。Runner 側でもローカル承認との完全一致と、専用 checkout の事前検査を開始条件にします。

登録済みの試験用一時ルートを `HUB_PILOT_TEST_ROOT` に、ネイティブ Git の絶対パスを `HUB_GIT_TEST_EXE` に指定し、`node --test --test-name-pattern 'registered correction' apps/local-runner/pilot.test.mjs` を実行します。架空の専用 checkout を試験コードで編集し、[#98 の独立測定](../../project-overview/github-live-review.md#運用者が立ち会うローカル修正)を使って、対象 HEAD、変更パス、完成ファイルと差分の SHA-256 を確認します。mTLS の結果受理と、再起動後の受領確認の再送も検証します。

公開フィクスチャで実編集を試す場合は、同じ試験を次の設定で実行します。対象は [公開 PR #1](https://github.com/Xpotato1024/hub-github-fixture/pull/1) の固定 HEAD とルート直下の `integration-marker.txt` 一件です。運用者が承認済みの変更前後の文字列を試験に固定しています。

1. 登録済みの一時ルート内に、試験専用の Codex ホームを用意し、公式 CLI の認証を済ませます。試験用ホームと checkout は別々のディレクトリに置きます。
2. 同じ Windows アカウントで、公式 CLI による [MXC 互換性の確認](https://learn.chatgpt.com/docs/windows/windows-sandbox#mxc-compatibility)を実行し、`MXC_OK` と終了コード 0 を確認します。
3. 既存の試験設定に加え、公式のネイティブ `codex.exe` の絶対パスを `HUB_REGISTERED_CORRECTION_CODEX`、試験専用ホームの絶対パスを `HUB_REGISTERED_CORRECTION_CODEX_HOME`、手順 2 の確認後に `HUB_REGISTERED_CORRECTION_MXC_CONFIRMED=1` を設定します。同じ `node --test --test-name-pattern 'registered correction' apps/local-runner/pilot.test.mjs` を実行します。

試験は HTTPS で公開フィクスチャを読み取り、専用 checkout を作成します。mTLS の開始要求を受けた Hub は、公開 GitHub API で PR が開いていること、リポジトリ ID、PR 番号と ID、完全な HEAD を照合します。照合後に有効期限、証明書、grant、試行の状態を SQLite 上で再確認して開始を一度だけ記録します。応答を失った場合は開始を再要求せず、運用者が状態を照合します。

Runner は MXC の `workspace-write` で公式 Codex を起動します。承認昇格、ツールのネットワーク、シェルを無効にし、Hub と GitHub の資格情報を子プロセスの環境に渡しません。Codex の完了イベントに加え、独立測定で HEAD、許可パス、バイト数、完成ファイルと差分の SHA-256 が確認できた場合にだけ検証済みの結果を返します。実編集に失敗すると試験は失敗します。

この試験での人の許可は明示的な opt-in と固定のローカル承認で与えます。通常の Runner CLI では試験モードは無効です。

### レビュー受付台帳との連携

Windows 配布版で登録連携を明示的に有効にし、登録済み Runner を `watch` で起動してから、レビュー受付で直接送出するか、運用者が解決済みの補足を送出します。Hub は対象の試行だけをキューに登録します。原文の保存や未解決の補足は確認待ちのままです。従来の手動修正には `start-correction` を使います。同一の試行で両方の開始はできません。

連携を有効にするには、既存のレビュー受付と手動修正の検証設定に加え、以下を設定します。

- `HUB_REVIEW_REGISTERED_QUEUE_DB` に既存 Runner 台帳の正規絶対パス
- `HUB_REVIEW_REGISTERED_RUNNER` と `HUB_REVIEW_REGISTERED_FINGERPRINT` に登録済み Runner 名と証明書の SHA-256 指紋
- `HUB_REVIEW_REGISTERED_REPO_ID` に既存 Git grant の論理リポジトリ ID
- `HUB_REVIEW_REGISTERED_EXPECTED_BYTES` に承認済み完成ファイルの UTF-8 バイト数

Windows 配布版では、[Hub の修正専用リスナー](../../scripts/distribution/README.md#windows-版で使えるレビュー機能)と [Runner のローカル承認](../../scripts/distribution/runner/README.md)を明示設定します。開始と初回結果受理の前に現在の PR を再観測し、対象リポジトリ、PR、base、head と両台帳の割当を照合します。Runner は起動時に読み込んだ承認と完全に一致する試行だけを扱います。

Windows 配布版の Hub は、レビュー台帳に予約された同じ試行を5秒間隔で確認します。保留中の送出を同じキューと割当に照合してから取得可能にします。送出から5分で開始と初回結果登録の期限を迎えます。開始済みの作業が不明な場合は既存の Runner 調停手順で正確な割当を扱います。

Hub は台帳に受理された Runner 結果を、専用 checkout で独立に測った差分とファイル SHA-256、およびその時点の PR 観測と照合します。PR を一時的に観測できない場合は検証保留にし、同じ試行を再確認します。Runner の登録・Git grant が有効な場合だけ同じレビュー試行に完了レシートを記録します。

手動復旧には localhost の運用者経路で `dispatch-registered` または `finish-registered` を使えます。本文に同じ `taskId`、`scopeId`、`attemptId`、`baseSha`、`headSha` を指定します。

## 自動試験と配布候補

```powershell
$env:HUB_PILOT_OPENSSL = $OpenSSL
# SQLite の再起動・照合を含めるには、登録済みの使い捨て一時ルートを指定
$env:HUB_PILOT_TEST_ROOT = $RegisteredTempRoot
& $Node --test (Join-Path $Repo 'apps/local-runner/pilot.test.mjs') (Join-Path $Repo 'apps/local-runner/practical.test.mjs') (Join-Path $Repo 'apps/local-runner/schedule.test.mjs')
& $Node --test (Join-Path $Repo 'apps/local-runner/workspace-inventory.test.mjs')
```

自動試験は架空の証明書と処理結果を使用します。上記の実機手順で、OS の HTTPS リスナー、端末間接続、両端末の Codex 実行を確認します。

Runner の配布候補は [SEA のアセット一覧](../../scripts/distribution/runner/assets.mjs) にあるモジュールとこの README です。Node で実行する場合は同じディレクトリに配置します。Codex CLI は端末で用意します。試験用 Hub の `hub.mjs` と `storage.mjs` は現行リポジトリの作業取得契約を参照します。
