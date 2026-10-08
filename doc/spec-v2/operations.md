# 配備・移行・復元

## ホストと正本の分離

当面はLLM-01 / Windows 11のネイティブGo実行ファイルで稼働させる。Main-01/NAS-01等の常駐サービス、port、firewall、監視設定は変更しない。WSLは既存方針どおりGit操作等に利用するが、Hubの実運用をWSL常駐へ依存させない。将来のLinux配備は別のIaC変更である。

| 対象 | 正本 | 再構築方法 |
|---|---|---|
| ソース/UI/Schema/migration/test | Xpotato-Hub GitHub | 指定commit/tagから再現ビルド |
| 実行成果物 | immutable Release＋checksum | windows/linux別の同一版成果物を取得 |
| DNS/Access/Tunnel/host service/ACL | 既存IaC repository | review済み宣言を再適用。アプリrepoからapplyしない |
| task/run/承認/監査/outbox | SQLite | 整合backupから復元しepoch/実行を照合 |
| credential/署名/暗号鍵 | 外部秘密情報管理 | 参照から再配布・必要に応じ再発行 |
| ログ/cache/temp | ホストローカル | 原則再生成、監査事実はDBに保存 |

親AGENTSはインフラsource of truthをHome-Serversと呼ぶ。実際の既存IaC repo/branch/Windows管理方式を適用前に確認し、新しい別管理repoを勝手に作らない。新サービス登録とcloudflared配置はこの管理経路で行う。Terraform state/planは暗号化・アクセス制御された別保管先とする。[S11,S12]

非秘密設定はAPP_DATA_DIR、APP_CONFIG_FILE、各listen address、public origin、issuer/audience、secret参照、authEpoch、connection allowlistを持つ。コード内にドライブ文字、IP、ユーザープロファイルを固定しない。例示パスは`D:\Xpotato-apps\xpotato-hub\releases\<version>`と`C:\ProgramData\XpotatoHub\data`であり、インストーラーの暗黙既定として実書込しない。

GoコアはOS非依存、Windows service管理だけplatform層へ隔離する。アプリの更新用権限と通常実行用権限を分ける。通常起動は非管理者、データとsecret参照先に必要なACLだけ与える。既存processを広く停止するスクリプトは禁止。

## Backup

稼働DBはローカルNTFS（将来LinuxはローカルFS）に置く。SMB/NAS/同期フォルダやOS間共有ファイルをライブ原本にしない。NAS等は承認済みbackup保存先としてのみ利用可能。[S07]

Online Backup APIまたは検証済みVACUUM INTO等で一貫したsnapshotを作り、DB本体だけを稼働中にコピーしない。backup manifestは作成日時、app version、schema version、実SQLite版、DB hash、添付asset hash一覧を含む。暗号化backupはホスト外へ置き、復号鍵は同じbackupと別に管理する。[S08]

原本とそのbackupをソースGitへ追加しない。DPAPI等のホスト固有暗号化を唯一のsecret復旧元にしない。添付fileを導入する場合はDBと対応するasset manifestを同じ世代へ含める。V1は大きな成果物は外部参照を基本にし、汎用file storageを先に作らない。

初期運用目標は日次backup、日次14世代＋週次8世代、RPO 24時間/RTO 1時間。いずれも未測定の目標であり保証値ではない。送信先/保持容量/復号責任者はIaC適用前に確認する。整合性検査だけでなくclean環境での実復元を定期試験する。

## 旧JSONからの一方向移行

1. 新版を別の架空DBで起動する。実接続・worker・通知はdisabled。現行の業務を止めずにoffline受入を終える。
2. 許可された時点で原本のコピーを取得し、元hash/revision/schema/件数をmanifestへ記録。コピー元を一切書き換えない。
3. 一つのimport transactionで全task/旧history/workflow/source参照を保存する。旧ID対応表とraw legacy snapshotを保持する。
4. 非構造化ownerや実行許可文字列を認証principal/新grantへ推測変換しない。曖昧なstatusはlegacy labelと未分類状態を残す。過去runがなければ未登録のまま。
5. 既存workflowの活動run/不明は本人が外部状態を照合する。旧版の「完了」や「受入」を新たな実行許可にしない。
6. タイトル/nextAction/notes/期限種類/URL/確認日時/Unicode/欠損を意味比較し、長文を切り詰めない。同じsource hashの再importは重複を作らない。
7. 本番切替の別承認後に旧版の更新受付を凍結し、最終snapshotを取得。旧writer/worker/connectorの停止を確認して新版を有効化する。
8. 切替後の書込正本はSQLiteだけ。旧JSONとbackupは保持するが、編集可能な二つの原本を並行運用しない。

旧版で表現できない新しいデータが保存された後、古いJSONだけへ戻すことは禁止する。新版DB/exportを保全し、read-only maintenanceでforward repairまたは検証済み逆移行を行う。

## ホスト移行・災害復元

更新/dispatch受付停止→外部run照合→最終backup→旧connector停止→新ホストへ指定Release/構成/DB/secretを再配置→recovery modeでdelegated read/write/配送を拒否して検証→新authEpochで接続/対象権限/grantを再確認→公開経路切替→旧credential失効、の順にする。

同一Cloudflare Tunnelの複数connectorを、独立SQLiteの旧新版へ同時接続しない。負荷分散はデータ同期ではなく、別DBに書込が分岐する。短い計画停止を許容して単一writerを維持する。[S10]

復元にはsnapshot後の外部実行・失効・ACK欠落がある可能性を含める。outboxを丸ごと自動再送せず、known external IDと未解決requestを照合。旧epochのgrantだけでなくconnection/project_accessも再確認まで無効。旧sessionとsubscription配送を再利用しない。再開の証拠と本人判断を新たな監査eventに記録する。

## 監視と保持

healthzは生存、readyzはDB/schemaの利用可否を示す。特定AIが未接続でも参照機能を利用不能にしない。監視指標はunknown run、最終観測経過、outbox最古待ち時間/失敗数、購読期限、DB容量、backup経過。詳細metricsは内部認証付き入口のみ。監視にLLMを起動しない。

通常log30日、監査event365日を初期保持案とする。active taskに必要なgrant/result、再送防止receipt/tombstoneは単なる期限で消さない。期限切れcursorはreset_requiredとし、無言で履歴を飛ばさない。保管上限やarchiveは実データ量を測定して設定し、上限到達を突然の全更新停止にしない。

## clean再構築のDone

旧LLM-01の作業tree/ユーザープロファイル/DPAPI鍵へアクセスできないWindows sandboxまたは試験VMで、Release、IaC宣言、backup、外部secretの再配布だけで起動できること。LinuxもCIの隔離runnerで同じDB復元と契約試験を行う。これはMain-01に試験サービスを設置する許可ではない。
