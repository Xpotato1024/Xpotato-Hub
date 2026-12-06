# Xpotato-Hub

個人のタスクと作業履歴を管理するローカルアプリです。

- **ローカル Hub**では、同じ端末の `localhost:4317` からタスクを編集できます。設定済みの Tailscale IPv4 の入口は閲覧専用です。[起動・停止と確認手順](docs/runbooks/local-operations.md)
- **プロジェクト概要デモ**では、架空データで進捗、PR・CI 表示、模擬レビューを試せます。[デモの操作と検証](project-overview/README.md)
- **GitHub App の接続検証**は、運用担当者が別途行った読み取り専用の確認です。CLI はレビュー中の [PR #22](https://github.com/Xpotato1024/Xpotato-Hub/pull/22) にあり、概要画面への接続は未実施です。[検証結果](docs/architecture/overview.md#github-app-の読み取り専用検証)

## デモを起動する

Node.js 24 を使い、リポジトリのルートから実行します。個人原本や Tailscale の設定は不要です。

```sh
cd project-overview
node server.mjs
```

既定では [http://127.0.0.1:4173/](http://127.0.0.1:4173/) で開けます。終了は Ctrl+C です。ビルド済み CSS を同梱しているため、起動に `npm install` は不要です。CSS を再生成するときは、先に `npm ci` を実行します。[CSS の再生成と検証](project-overview/README.md#検証とスタイル)

## タスクを管理する

個人原本は Git 管理外の `runtime/data/tasks.json` です。更新時のバックアップは `runtime/data/backups` に保存されます。タスクは手入力で明示的に更新し、自動同期は行いません。[タスクの更新手順](docs/runbooks/task-updates.md)

ローカル Hub の実装は `apps/local-hub/` にあり、リポジトリ直下の `server.mjs` と `tailnet-view.mjs` から起動できます。編集は localhost、既存の Tailscale IPv4 経由のアクセスは ACL に従う閲覧専用です。[責務別のリポジトリ構成](docs/architecture/repository-layout.md)

「あなたの対応」から作業を確認し、「プロジェクト」で状態の内訳、「全タスク」で検索と絞り込みを確認できます。タスク詳細から戻ると、元の条件と位置に復帰します。[タスク画面の設計](docs/decisions/ADR-0102-task-navigation.md)

実行台帳では、実行の登録、進捗、結果、本人による確認を、タスクの業務状態と分けて記録します。[実行台帳の操作・回復](docs/runbooks/execution-ledger.md)

構成、設計判断、過去の検証記録は [文書一覧](docs/README.md) を参照してください。

## Windows にインストールする

Windows x64 では通常ユーザーとして GUI または PowerShell からインストールできます。セットアップを実行するたびに、利用者が Apache License 2.0 への同意を明示します。[Windows セットアップ手順](scripts/distribution/windows/README.md#インストールと起動)

## ライセンス

Hub 本体は [Apache License 2.0](LICENSE) で提供します。著作権表示と同梱コンポーネントのライセンスは、それぞれ [NOTICE](NOTICE) と [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md) を参照してください。
