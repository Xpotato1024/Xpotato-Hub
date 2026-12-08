# Xpotato-Hub の文書

| 確認したいこと | 参照先 |
| --- | --- |
| 人のレビューを依頼する前の機械検証 | [レビュー前の機械検証](runbooks/review-checks.md) |
| 通勤中の PR レビューに向けた実装順序と完了条件 | [実装ロードマップ](roadmap.md) |
| ローカル Hub の構成と接続の境界 | [構成と接続状況](architecture/overview.md) |
| ローカル Hub の初回準備、起動・停止、稼働確認 | [ローカル Hub の運用](runbooks/local-operations.md) |
| LLM-01 の非公開 HTTPS 入口の事前確認と有効化条件 | [非公開 Hub 入口](runbooks/private-tailnet-ingress.md) |
| Runner 実証の端末登録と作業履歴 | [端末・作業管理](runbooks/runner-management.md) |
| Runner の初回準備とスマホからのプロバイダー認証の提案 | [Runner の初回準備とモバイル認証](architecture/runner-onboarding.md) |
| 授業・業務の起票、準備、成果物レビューをつなぐ提案 | [要件・受入条件](requirements/task-intake.md)・[詳細設計](architecture/task-intake.md) |
| タスクの状態・根拠の更新 | [明示更新の手順](runbooks/task-updates.md) |
| 実行の登録、結果確認、回復 | [実行台帳の操作・回復](runbooks/execution-ledger.md) |
| Runner への固定プロファイルの定期割り当て | [ローカル定期実行の管理と試験](runbooks/local-runner-schedule.md) |
| 承認済みチェックアウトの HEAD と変更状況の確認 | [Runner の Git 事前確認](runbooks/local-runner-git-preflight.md) |
| GUI の表記・共通スコープ・画面別の条件 | [GUI 全体の情報設計](architecture/gui-information-design.md) |
| 合成デモの起動・操作・検証 | [プロジェクト概要の README](../project-overview/README.md) |
| 設計判断の経緯・状態・置換 | [ADR 一覧](decisions/README.md) |
| 現在のディレクトリと将来の再配置案 | [リポジトリ構成](architecture/repository-layout.md) |

`architecture/` は現行の構成と責務を説明し、将来案には提案と明記します。`runbooks/` は現行の手順、`decisions/` は設計判断の記録です。設定例は [config/](../config/) にあり、実環境の設定や個人原本は Git 管理外の `runtime/` に置きます。

## 実接続の検討

2026-12-05 の運用担当者向け GitHub App 検証では、専用インストールを 1 リポジトリに限定し、PR #21 を取得しました。チェック実行とコミットステータスはいずれも 0 件で、CI は未確認です。概要画面への GitHub App の接続は未実施です。[観測結果と適用範囲](architecture/overview.md#github-app-の読み取り専用検証)

[PR #18](https://github.com/Xpotato1024/Xpotato-Hub/pull/18) は実接続の設計提案です。[PR #22](https://github.com/Xpotato1024/Xpotato-Hub/pull/22) の読み取り専用 CLI と [PR #29](https://github.com/Xpotato1024/Xpotato-Hub/pull/29) のローカル用レビュー画面は main に取り込み済みです。

## 過去の検証記録

- [ローカル Hub の移行記録（2026-12-05 整理）](history/local-migration.md)
- [実行台帳のローカル実装と隔離 mock の検証（2026-10-07）](history/execution-ledger-2026-10-07.md)
- [表示層の可読性 QA（2026-10-08）](history/ui-readability.md)と[測定値・ソースハッシュ](history/ui-readability-metrics.json)

`history/` は当時の観測・手順・検証条件を保存します。現在の稼働状況や操作の判断には構成文書と運用手順を参照してください。通常の旧版は Git 履歴から参照できます。
