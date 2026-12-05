# Xpotato-Hub

個人の作業と暮らしの情報を集約するローカルアプリです。現在は日本語のタスク一覧を提供します。将来はカレンダーや部屋のスマートデバイスなどを統合できる拠点を目指します。今回、スマートデバイス機能の実装や接続は行っていません。

保存場所は **D:\Xpotato-apps\xpotato-hub**。Node.js 22以上で動くHTML/CSS/JavaScript構成で、追加frameworkやパッケージは不要です。

[文書一覧](docs/README.md)から設計・運用・判断記録を参照できます。[プロジェクト概要デモ](project-overview/README.md)では、架空データで進捗やPR・CI、模擬レビューを試せます。

## 起動・停止

```powershell
Set-Location 'D:\Xpotato-apps\xpotato-hub'
powershell -NoProfile -File scripts/run.ps1 start
powershell -NoProfile -File scripts/run.ps1 status
powershell -NoProfile -File scripts/run.ps1 stop
```

localhost:4317は編集用、Tailscale IPv4:4319は閲覧専用です。現在の正確なURLと起動processはGit対象外のruntime/processes.jsonに記録します。Tailscale入口のアクセス範囲は既存ACLに従い、本人アカウント照合はありません。LAN/wildcardにはbindせず、ACL/firewall/service永続化を変更しません。再起動後は手動で起動します。

## 原本とGitの境界

runtime/data/tasks.jsonが唯一の個人原本です。タスクと変更前後の履歴を保持し、更新時にruntime/data/backupsへsnapshotを保存します。手入力・明示更新方式で、自動同期はありません。未確認を完了扱いにしません。

コード・架空テストfixture・一般的な運用文書だけをGit管理します。個人原本、履歴、ネットワーク設定、ログ、スクリーンショット、旧運用記録はruntime/に置き、Gitから除外します。架空のconfig例は設定値を実環境に合わせてruntime/configに保存して使用します。

```powershell
node --test
node scripts/data.mjs validate
node scripts/check-text.mjs
node scripts/verify-direct-view.mjs
```

Git管理先は本人が作成したprivate repository [Xpotato1024/Xpotato-Hub](https://github.com/Xpotato1024/Xpotato-Hub)です。Git操作は親AGENTS.mdに従いWSLで行い、feature branchとPull Requestを使用します。GitHubの初期README・履歴を保持し、元のローカル実装履歴を残した別の送信用履歴で実接続先を一般化しています。ローカルcommitのauthorはrepo-localのCodex / codex@localhostで、global設定は変更しません。

GitHubからcloneしたコードには個人task原本やruntime設定は含まれません。実データを使う場合は、本人が管理するローカル原本をGit対象外のruntime/data/tasks.jsonへ明示的に配置し、[更新手順](docs/runbooks/task-updates.md)に従って検証します。自動同期・MCP接続・外部公開は未実施です。

[更新手順](docs/runbooks/task-updates.md)と[起動・移行・rollback](docs/runbooks/local-operations.md)を参照してください。

画面はDADSの公式HTMLサンプルを部分採用しています。[採用元・license・設計判断・実測QA](docs/decisions/ADR-0101-dads-adoption.md)を参照してください。個人データの写るQA画像はruntime/qaに保存し、Gitから除外します。

画面の入口は「あなたの対応」です。「プロジェクト」で状態の内訳、「全タスク」で検索と絞込を確認できます。task詳細から戻ると元の条件と位置へ復帰します。[再設計の理由と検証](docs/decisions/ADR-0102-task-navigation.md)に記録しています。比較画像はGit外のruntime/qa/redesign/report.htmlで閲覧できます。

カンバン・実行台帳では、実行登録・claim・進捗・session・結果・本人確認とevent logを業務状態から分けて管理します。既存44件の実行履歴は推測せず未登録と表示します。[台帳の操作・回復](docs/runbooks/execution-ledger.md)と[MCP準備の記録](docs/history/execution-ledger-2026-10-07.md)を参照してください。外部通知・dot接続・自動実行は未接続です。

既存UIの説明整理とreflowの判断は[ADR-0103（旧 ADR-003）](docs/decisions/ADR-0103-readable-ui.md)、架空fixtureによる実測と再現手順は[可読性QA](docs/history/ui-readability.md)に記録します。
