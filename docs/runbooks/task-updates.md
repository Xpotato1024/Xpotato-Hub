# 台帳の保守：明示更新の手順

通常起動の Hub は閲覧専用です。localhost でも `PUT /api/tasks` は台帳を更新しません。閲覧可能な範囲と入口の違いは [README](../../README.md)、通常の起動は [ローカル Hub の運用](local-operations.md) を参照してください。

認証付き hosted operator や署名済み Runner は、権限を持つ所有者が別途選択した場合の経路です。標準の新規環境で稼働しているとは限りません。[通常の運用と責務](../architecture/overview.md#通常の運用と責務)

## 従来の保守経路

旧手順の localhost `PUT /api/tasks` は現行の通常起動では使えません。以下の CLI と直接編集は、画面のタスク作成手順ではなく、既存原本の例外的な保守に関する記録です。実行前に対象と権限を確認し、停止中の原本とバックアップを保全してください。正式期限、自主目標、候補は区別し、確認した状態と根拠を記録します。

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

実行台帳の旧操作と現行経路の区別は[実行台帳の手順](execution-ledger.md)を参照してください。業務状態の完了とは別に管理し、lease期限切れや失敗を自動再実行しません。
