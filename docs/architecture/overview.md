# Hub の構成と接続状況

## ローカルのタスク管理

ローカル Hub の[編集サーバー](../../apps/local-hub/server.mjs)は localhost で管理画面と更新 API を提供し、[閲覧サーバー](../../apps/local-hub/tailnet-view.mjs)は既存の Tailscale IPv4 にバインドします。どちらも `/` から同じ概要画面 `/project/` に移動します。localhost が原本から概要用の読み取り応答を作り、Tailnet は既存の ACL の範囲でその応答と `/api/tasks` を中継します。[起動・停止とアクセスの境界](../runbooks/local-operations.md)

タスクの原本は Git 管理外の `runtime/data/tasks.json` です。実行台帳は同じ原本を共有し、業務状態と実行状態、実行結果の確認を分けて記録します。[台帳の操作と回復](../runbooks/execution-ledger.md)

リポジトリには認証アダプターの注入を必要とする [MCP ファクトリー](../../apps/local-hub/mcp/server.mjs) と [隔離 Events mock](../../apps/local-hub/mcp/events.mjs) があります。ローカル編集・閲覧の入口から外部 MCP Events や Dot への接続は未実施です。[ローカル実装と mock の検証記録](../history/execution-ledger-2026-10-07.md)

## プロジェクト概要の合成デモ

[project-overview/](../../project-overview/) の単体デモでは、進捗マップ、履歴、PR・CI 表示に架空データを使います。CI はリビジョン別の模擬証跡です。レビューとマージはページのメモリー内でシミュレーションします。SQLite の履歴アダプターはローカルの検証用です。[デモの起動と操作](../../project-overview/README.md)

## GitHub App の読み取り専用検証

2026-12-05 に運用担当者が、対象 1 リポジトリに限定した専用インストールを使い、PR #21 を取得しました。チェック実行（check runs）は 0 件、コミットステータス（commit statuses）は 0 件でした。この観測での CI 判定は **未確認** です。

CLI と運用手順はレビュー中の PR #22 にあります。概要画面への実接続、実際の承認・マージ・デプロイ、Cloudflare や IaC の適用は未実施です。[PR #22 の運用手順（検証対象の版）](https://github.com/Xpotato1024/Xpotato-Hub/blob/3eba4a43da1daf699006b0e3aa79da17a9dfc47e/project-overview/README-GitHub-canary.md)

## レビュー中の提案

| PR | 状態と範囲 |
| --- | --- |
| [#18 実接続・Access 認証・PWA 通知の設計](https://github.com/Xpotato1024/Xpotato-Hub/pull/18) | Open。実接続の設計案 |
| [#22 GitHub PR・CI の読み取り専用検証](https://github.com/Xpotato1024/Xpotato-Hub/pull/22) | Open。許可された 1 リポジトリを読み取る CLI |

両 PR は独立してレビュー中です。将来 #18 を取り込む際は、同 PR の ADR を予約済みの番号 0001 のまま `docs/decisions/` に移し、日付・状態・適用範囲を記載して一覧を更新します。参照リンクは移転先へ更新し、既存の参照を維持する必要がある旧パスには移転案内を残します。一覧への追加は ADR 本文の取り込みと同時に行います。[ADR の採番と状態](../decisions/README.md#採番と状態)
