# ローカル Runner の定期実行を試す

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
5. 試験後は管理 CLI で予定を無効化します。すでに確定した割り当ては通常の取得・返却・照合の対象です。両端末の `watch` と試験用 Hub を Ctrl+C で終了し、試行の終了を確認してから試験用ファイルを片付けます。

```powershell
& $Node $Hub $Db schedule-disable sum-pilot
& $Node $Hub $Db schedule-list sum-pilot
```

## 停止・遅延・未完了時の扱い

- 1 秒ごとの判定で、有効かつ期限到来済みの予定を最大 32 件処理します。次回予定時刻が古い順で、同時刻は予定 ID 順です。Hub の停止中も DB の次回予定時刻は保持されます。通常の UTC 時計を使い、判定のタイミングはプロセスの稼働状況に依存します。
- 予定ごとに、判定時点までのうち最新の一回だけを候補にします。古い回はまとめて見送り、`firstDueMs`（この判定範囲の先頭）、`dueMs`（候補）、`earlierSkipped`（先頭から候補の手前までの回数）を残します。時刻欄は UTC の Unix エポックからのミリ秒です。Runner が失効・期限切れなら `skipped-runner-unavailable`、候補が 30 秒を超えて遅れていれば `skipped-late`、未完了の割り当てがあれば `skipped-busy` と記録し、次の間隔へ進みます。見送った回の再投入はありません。
- Runner の接続状況を判定するハートビートはありません。承認と証明書が有効なオフライン端末にも、空きがあれば一件確定します。その割り当ては、端末が復帰したときも同じ ID で取得できます。端末が応答しない間は以後の回が見送られ、別端末への切り替えは行いません。開始が不確かな試行は [端末での確認と照合](../../apps/local-runner/README.md#開始が不確かな割り当てを閉じる) に従います。
- 同じ予定 ID と同じ内容を指定すると既存の登録を返します。内容の変更は拒否します。無効化した予定は履歴を保持し、再開する場合は新しい ID で明示的に登録します。`schedule-list <予定 ID>` は直近 50 件の判定を新しい順に表示します。
- 判定、割り当て、次回予定の更新は同じ SQLite トランザクションです。割り当てが確定しても、モデルの実行成功は Runner の返却で確認します。自動試験は架空の証明書と結果を使います。端末間の到達性と実際の Codex 実行は上記の実機手順で確認します。
