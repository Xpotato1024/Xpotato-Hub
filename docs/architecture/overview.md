# Hub の構成と接続状況

## ローカルのタスク管理

リポジトリ直下の [server.mjs](../../server.mjs) が localhost の編集画面を配信します。[tailnet-view.mjs](../../tailnet-view.mjs) は既存 Tailscale IPv4 の閲覧専用入口です。実際の起動・停止とアクセス境界は [ローカル Hub の運用](../runbooks/local-operations.md) を参照してください。

タスクの原本は Git 管理外の `runtime/data/tasks.json` です。実行台帳は同じ原本を共有し、業務状態と実行状態、実行結果の確認を分けて記録します。[台帳の操作と回復](../runbooks/execution-ledger.md) を参照してください。

リポジトリには認証アダプターの注入を必要とする [MCP のファクトリー](../../mcp-server.mjs) と [隔離 Events mock](../../mcp-events.mjs) があります。ローカル編集・閲覧の入口から外部 MCP Events や Dot に接続する経路は未接続です。[ローカル実装と mock の検証記録](../history/execution-ledger-2026-10-07.md) を参照してください。

## プロジェクト概要の合成デモ

[project-overview/](../../project-overview/) の進捗マップ、履歴、PR・CI 表示、模擬レビューは架空データで動きます。CI は模擬のリビジョン別証跡で、レビューとマージはメモリー内のシミュレーションです。SQLite の履歴アダプターはローカルの検証用です。起動と試し方は [デモの README](../../project-overview/README.md) を参照してください。

## 検討中の実接続

| PR | main への取り込み状況 |
| --- | --- |
| [#18 実接続・Access 認証・PWA 通知の設計](https://github.com/Xpotato1024/Xpotato-Hub/pull/18) | Open の設計案 |
| [#22 GitHub PR・CI の読み取り専用検証](https://github.com/Xpotato1024/Xpotato-Hub/pull/22) | Open の CLI 提案。対象は許可された 1 リポジトリでの読み取り検証 |

採用・実装の状態は各 PR で追跡します。実接続の受入と設定・配備は個別に確認します。
