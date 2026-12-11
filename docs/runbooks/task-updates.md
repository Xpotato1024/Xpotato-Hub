# 台帳の保守：明示更新の手順

この手順は例外的な保守用です。通常の依頼は窓口の常駐 AI に伝え、オーケストレーターが Hub の認可済み操作を使います。[通常の運用と責務](../architecture/overview.md#通常の運用と責務)

原本の更新には既存の localhost の `PUT /api/tasks` または下記の報告反映 CLI を使います。確認した残件・状態・次の行動・担当・期限・根拠と更新理由を記録します。確認を明示した更新だけが最終確認日時を更新します。完了には確認日時と完了根拠が必要です。

正式期限、自主目標、候補を区別します。候補日は年や日付が不明ならnullのまま残します。古い情報は7日以上で表示します。画面の原本読込日時と各タスクの確認日時を混同しません。

runtime/data/tasks.jsonにはrevisionと更新履歴を保存します。古いrevisionでの保存は拒否されるため、原本を再読込して内容を確認します。Tailscaleの入口は閲覧専用で、更新はlocalhostから行います。

受領報告をCLIで反映する場合、個人のreport fileはruntime/以下へ保存してください。

```powershell
node scripts/report.mjs revision
node scripts/report.mjs runtime/report.json
```

reportの形式はbaseRevisionとupdates（id、changes、reason、confirm）です。古いrevisionなら保存を開始しません。複数件は順に保存するため、途中失敗した場合は履歴と最新revisionを確認します。自動retryや自動同期はしません。

直接JSONを編集する場合はアプリを停止し、原本をruntime/以下へbackupしてから変更・validate・再起動します。復元はsnapshotを確認したうえで行い、原本・履歴をGitへ追加しません。

## バックアップの検証

リポジトリのルートから PowerShell で、検証するバックアップのパスを1つ指定します。相対パスは現在のディレクトリが基準です。絶対パスも指定できます。

```powershell
node scripts/data.mjs validate-backup ".\runtime\data\backups\revision-123-example.json"
```

通常ファイルの JSON をローカルパスで指定します。Windows でドライブ文字を付ける場合は絶対パスを指定します。URL、UNC パス、デバイスパス、および末尾の項目がシンボリックリンク、ディレクトリ、名前付きパイプ（FIFO）のパスはエラーになります。

検証に成功すると、タスク件数、revision、履歴件数を表示します。ファイルの書き換えや稼働中の原本への復元は行いません。

実行台帳への登録・進捗・結果は[実行台帳の手順](execution-ledger.md)を使います。業務状態の完了とは別に管理し、lease期限切れや失敗を自動再実行しません。
