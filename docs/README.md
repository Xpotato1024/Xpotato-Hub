# Xpotato-Hub の文書

| 確認したいこと | 参照先 |
| --- | --- |
| 現行のローカル Hub、合成デモ、接続の検討状況 | [構成と接続状況](architecture/overview.md) |
| 起動・停止、移行、切り戻し | [ローカル Hub の運用](runbooks/local-operations.md) |
| タスクの状態・根拠の更新 | [明示更新の手順](runbooks/task-updates.md) |
| 実行の登録、結果確認、回復 | [実行台帳の操作・回復](runbooks/execution-ledger.md) |
| 合成デモの起動・試し方・検証 | [プロジェクト概要の README](../project-overview/README.md) |
| 設計判断の経緯・状態・置換 | [ADR 一覧](decisions/README.md) |
| 現在のディレクトリと将来の再配置案 | [リポジトリ構成](architecture/repository-layout.md) |

`architecture/` は現行の構成と責務を説明します。将来案には提案と明記します。`runbooks/` は現行の手順です。`decisions/` は当時の判断を記録します。設定例は [config/](../config/) にあり、実環境の設定や原本は Git 管理外の `runtime/` にあります。

## 過去の検証記録

- [実行台帳のローカル実装と隔離 mock の検証（2026-10-07）](history/execution-ledger-2026-10-07.md)
- [表示層の可読性 QA（2026-10-08）](history/ui-readability.md)と[測定値・ソースハッシュ](history/ui-readability-metrics.json)

`history/` は当時の観測・手順・検証条件を保存します。現在の稼働状況や操作の判断には構成文書と運用手順を参照してください。通常の旧版は Git 履歴から参照できます。
