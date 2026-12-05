# 明示更新の手順

localhost:4317で詳細を開き、確認した残件・状態・次action・owner・期限・根拠を入力して、更新理由を保存します。「根拠を確認した」にチェックした時だけ最終確認日時を更新します。完了には確認日時と完了根拠が必要です。

正式期限、自主目標、候補を区別します。候補日は年や日付が不明ならnullのまま残します。古い情報は7日以上で表示します。画面の原本読込日時と各タスクの確認日時を混同しません。

runtime/data/tasks.jsonにはrevisionと更新履歴を保存します。画面が古い場合はrevision競合で保存を拒否し、再読込して内容を確認します。Tailscaleの入口は閲覧専用で、更新はlocalhostから行います。

受領報告をCLIで反映する場合、個人のreport fileはruntime/以下へ保存してください。

```powershell
node scripts/report.mjs revision
node scripts/report.mjs runtime/report.json
```

reportの形式はbaseRevisionとupdates（id、changes、reason、confirm）です。古いrevisionなら保存を開始しません。複数件は順に保存するため、途中失敗した場合は履歴と最新revisionを確認します。自動retryや自動同期はしません。

直接JSONを編集する場合はアプリを停止し、原本をruntime/以下へbackupしてから変更・validate・再起動します。復元はsnapshotを確認したうえで行い、原本・履歴をGitへ追加しません。

## 画面での操作

「あなたの対応」「プロジェクト」「全タスク」からtaskの次の行動を選び、詳細の「明示更新」を開きます。キャンセル・Escape・ブラウザの戻るは未保存入力を破棄します。新規追加はlocalhostの「タスク追加」から行い、保存後は新しいtask詳細で内容を確認できます。閲覧専用入口には追加操作を表示せず、詳細の更新を無効にします。

実行台帳への登録・進捗・結果は[実行台帳の手順](execution-ledger.md)を使います。業務状態の完了とは別に管理し、lease期限切れや失敗を自動再実行しません。
