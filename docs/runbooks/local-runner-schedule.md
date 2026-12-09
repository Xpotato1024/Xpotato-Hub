# ローカル Runner の定期実行を管理する

## localhost の管理画面

Hub を起動する PowerShell セッションで、Runner Hub の `serve` に渡す初期化済み SQLite ファイルの絶対パスを指定します。Node 版と Windows 配布版で同じ環境変数を使います。

```powershell
$env:HUB_RUNNER_SCHEDULE_DB = 'C:\path\outside-repo\runner.sqlite'
```

1. 通常の手順で localhost 版 Hub を起動し、「端末・作業管理」から「定期実行の管理」を開きます。
2. 予定 ID、承認済み Runner、初回 UTC 時刻、60〜86,400 秒の間隔を入力して登録します。対象は固定の `pilot-codex-sum-v1`（`17 + 25`）です。
3. 「再読込」で次回予定、直近の予定回の状態、最後に受領した結果を確認します。見送りの後も最後の結果を参照できます。開始許可や割り当ての記録だけの段階では結果は表示されません。 各予定の「最近の実行・見送り履歴」を開くと、その予定の時刻と状態を新しい順に最大 50 件取得します。一覧を開くだけでは履歴は取得しません。
4. 「停止する」で次回以降の割り当てを止めます。確定済みの割り当てと履歴は残ります。
5. 停止済みの予定で「再開する」を選び、確認します。予定 ID、Runner、実行プラン、間隔、履歴を引き継ぎます。再開には Runner の承認と有効な証明書が必要です。メモリ採取では Runner の参加登録も有効である必要があります。

定期判定は Runner Hub 側で行います。実際に割り当てるには `serve --enable-schedules` で稼働させてください。画面に表示される次回予定は SQLite に保存された時刻です。

localhost の同一オリジンから `PATCH /api/local/schedules` に `{"scheduleId":"sum-pilot"}` を送ると停止し、`{"scheduleId":"sum-pilot","action":"resume"}` を送ると再開します。各操作で指定できる項目は例のとおりです。

設定と SQLite ファイルは信頼済み OS ユーザーの管理下に置きます。端末一覧用の `HUB_RUNNER_PILOT_SNAPSHOT` には従来どおり別の読み取り専用コピーを指定します。画面は Runner 台帳の新規作成やスキーマ更新を行いません。管理ポートはローカルの OS セッションから使い、プロキシで公開しないでください。Tailnet 閲覧入口では定期実行画面と API を公開しません。解除は起動用シェルで `Remove-Item Env:HUB_RUNNER_SCHEDULE_DB` を実行し、次回の Hub 起動に反映します。

### メモリ採取を定期実行する

1. 承認済み Runner の端末で、`url`、`caFile`、`certFile`、`keyFile`、`stateDir` の 5 項目だけを含むローカル JSON 設定ファイルを用意します。そのファイルを Runner CLI の第 1 引数に渡し、先に `watch-host-memory` を起動したままにします。

   ```powershell
   & $Node $Runner $Config watch-host-memory
   ```

2. localhost 版 Hub の `/management/schedules` で「メモリ採取」と、メモリ採取への参加を表明して画面に表示された Runner を選び、初回 UTC 時刻と間隔を指定して登録します。
3. Hub の同じ画面で「再読込」を押し、採取結果を確認します。

Runner CLI の `run-host-memory` も同じ設定ファイルを第 1 引数に取り、採取機能を登録して 1 回だけポーリングします。無人の定期実行では `watch-host-memory` を稼働させてください。更新が途絶えると採取機能の登録は最長 5 分で失効し、利用できない間の新規予定回は見送られます。開始済みの回の受領記録は、同じ証明書が引き続き有効であれば再送できます。

メモリ採取にプロバイダーのアカウントは不要です。生成した試験用証明書を使ってローカル TLS で動作を確認しました。署名付き配布の承認は未取得です。

## 管理 CLI で試す

LLM-01 の試験用 Hub から、承認済みの WS-01 Runner 一台へ定期的に割り当てます。固定プロファイル `pilot-codex-sum-v1` の入力は架空の整数 `17, 25` で、期待結果は 42 です。Runner は従来どおり、端末に導入済みで認証済みの Codex CLI の GPT-6.2 Sol を起動します。

## 2 台で再現する

1. [ローカル Runner パイロットの手順 1〜3](../../apps/local-runner/README.md) に沿って、試験専用の SQLite、空の作業領域、専用の Runner 状態領域を使います。2 台を別々の証明書で登録し、Hub 側で各指紋を照合して承認します。実機試験は、すでに承認済みのプライベート HTTPS 経路と試験用の保存先を使える場合に行います。Node は Hub 側で 24、各 Runner で 22.17 以降を使います。
2. 初回登録時に起動した試験用 Hub を Ctrl+C で止め、同じ試験用 DB と証明書で前景起動します。定期実行は `--enable-schedules` を付けたプロセスで動きます。このフラグを省いた起動では、登録済みの予定があっても割り当てを生成しません。

```powershell
& $Node $Hub $Db serve $HubIp 48443 $ServerKey $ServerCert --enable-schedules
```

3. 両端末でそれぞれの Runner 設定を使い、`& $Node $Runner $Config watch` を起動します。LLM-01 の別の管理端末ウィンドウで、約 20 秒後を初回とする予定を登録します。指定できる間隔は 60〜86,400 秒、時刻は `YYYY-MM-DDTHH:mm:ssZ` またはミリ秒 3 桁付きの UTC 形式です。

```powershell
$First = [DateTimeOffset]::UtcNow.AddSeconds(20).ToString("yyyy-MM-dd'T'HH:mm:ss'Z'", [Globalization.CultureInfo]::InvariantCulture)
& $Node $Hub $Db schedule-create sum-pilot ws-01 $First 120
& $Node $Hub $Db schedule-list
& $Node $Hub $Db schedule-list sum-pilot
& $Node $Hub $Db inspect
```

4. 初回時刻の前は割り当てが空であることを確認します。初回時刻の後は `schedule-list sum-pilot` に `assigned` が一件現れます。履歴の `workId` と `inspect` の行を照合し、宛先が `ws-01`、結果が 42 であることを確認します。LLM-01 側の Runner は待機を続けます。古い割り当てがない試験用 DB を使うと、他の作業をこの結果と区別できます。
5. 試験後は管理 CLI で予定を無効化します。確定済みの割り当てには引き続き開始期限が適用されます。開始許可済みの試行は返却・照合の対象です。両端末の `watch` と試験用 Hub を Ctrl+C で終了し、試行の終了を確認してから試験用ファイルを片付けます。

```powershell
& $Node $Hub $Db schedule-disable sum-pilot
& $Node $Hub $Db schedule-list sum-pilot
```

## 停止・遅延・未完了時の扱い

- 1 秒ごとの判定で、有効かつ期限到来済みの予定を最大 32 件処理します。次回予定時刻が古い順で、同時刻は予定 ID 順です。Hub の停止中も DB の次回予定時刻は保持されます。通常の UTC 時計を使い、判定のタイミングはプロセスの稼働状況に依存します。
- 予定ごとに、判定時点までのうち最新の一回だけを候補にします。古い回はまとめて見送り、`firstDueMs`（この判定範囲の先頭）、`dueMs`（候補）、`earlierSkipped`（先頭から候補の手前までの回数）を残します。時刻欄は UTC の Unix エポックからのミリ秒です。Runner が失効・期限切れなら `skipped-runner-unavailable`、候補が 30 秒を超えて遅れていれば `skipped-late`、未完了の割り当てがあれば `skipped-busy` と記録し、次の間隔へ進みます。見送った回の再投入はありません。
- 承認と証明書が有効な端末には、未接続でも空きがあれば一件割り当てます。各回の開始期限 `latestStartMs` は予定時刻 `dueMs` の30秒後です。Hub が SQLite の書き込みトランザクション内で開始を判定し、期限ちょうどまで許可します。更新前に保存された各回にも、元の予定時刻から同じ期限を設定します。
- 期限を過ぎた未許可の割り当ては、次の定期判定、対象端末からの取得・開始要求、または新規手動割り当ての処理で終了します。`schedule-list <予定 ID>` の `expired-unstarted` と `expiredAtMs` で、Hub が終了を記録した時刻を確認できます。`inspect` には元の作業・試行 ID と、取得済みならその受領記録も残ります。次の予定回は空いた枠を使用できます。期限切れの回は再投入されません。
- 開始許可を保存済みの割り当ては、端末が応答しなくても枠を保持します。`inspect` の `startedAt` は Hub が開始を許可した時刻です。許可の応答を失った場合や端末での実行状況が不明な場合は、[端末での確認と照合](../../apps/local-runner/README.md#開始が不確かな割り当てを閉じる) に従います。手動で割り当てた作業に開始期限はありません。
- 同じ予定 ID と同じ内容で登録すると、停止状態を含めて既存の登録を返します。内容の変更は拒否します。`schedule-list <予定 ID>` は直近 50 件の判定を新しい順に表示します。
- 停止済みの予定を再開すると、保存済みの次回予定時刻以降にある元の予定回のうち、再開処理時点より後の最初の回を次回に設定します。再開時点までに過ぎた回の割り当てや見送り履歴は作成しません。有効な予定に再開を要求し、Runner が引き続き利用できる場合は、現在の予定を返します。
- 判定、割り当て、次回予定の更新は同じ SQLite トランザクションです。割り当てが確定しても、モデルの実行成功は Runner の返却で確認します。自動試験は架空の証明書と結果を使います。端末間の到達性と実際の Codex 実行は上記の実機手順で確認します。

## 自動テスト

```powershell
npm test
node --test test/schedule-management.test.mjs apps/local-runner/schedule.test.mjs
```

管理 API の試験は一時 SQLite と架空の Runner を使い、登録、割り当て、開始許可、結果の受領、停止、同じ予定の再開を確認します。再開後も履歴が残り、停止中の予定回が追加されないことを確認します。`HUB_PILOT_TEST_ROOT` に使い捨ての絶対ディレクトリを指定すると、CLI と複数 SQLite 接続での競合試験も実行します。
