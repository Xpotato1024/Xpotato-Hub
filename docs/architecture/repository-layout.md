# リポジトリ構成

| 場所 | 責務 |
| --- | --- |
| 直下の [server.mjs](../../server.mjs) と [tailnet-view.mjs](../../tailnet-view.mjs) | CLI 起動と既存 import の互換入口 |
| [apps/local-hub/](../../apps/local-hub/) | localhost の編集サーバーと Tailscale IPv4 の閲覧サーバー |
| [apps/local-hub/storage/](../../apps/local-hub/storage/) | タスク原本と実行台帳の読み書き |
| [apps/local-hub/domain/](../../apps/local-hub/domain/) | 実行台帳の状態遷移と業務ルール |
| [apps/local-hub/mcp/](../../apps/local-hub/mcp/) | MCP ファクトリー、隔離 Events mock、委譲契約 |
| [public/](../../public/) | ローカル Hub の画面とブラウザー用モジュール |
| [project-overview/](../../project-overview/) | プロジェクト概要と模擬レビューの合成デモ。起動方法は [同ディレクトリの README](../../project-overview/README.md) |
| [scripts/](../../scripts/) と [test/](../../test/) | ローカル Hub の起動・検証ツールと回帰テスト |
| [config/](../../config/) | Git に置く架空の設定例 |
| `runtime/` | Git 管理外の個人原本・履歴・実設定・ログ・検証証拠 |
| [docs/](../README.md) | 構成、手順、判断、過去の証拠の文書 |

## 起動とアクセスの境界

- `node server.mjs`、`node tailnet-view.mjs` の引数と `scripts/run.ps1` の起動先は従来どおりです。ポートとプロセス登録先 `runtime/processes.json` は[運用手順](../runbooks/local-operations.md)に従います。
- 編集サーバーはリポジトリ直下の `public/` と `runtime/data/tasks.json` をモジュールの位置から解決します。静的ファイルの配信は既存の許可リストに従います。閲覧 CLI に渡した相対設定パスは呼び出し元の作業ディレクトリを基準にします。
- 更新は localhost から行います。既存の Tailscale IPv4 にバインドする入口は閲覧専用で、利用者の認可は既存の tailnet ACL に委ねます。
