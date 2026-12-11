# Xpotato-Hub

窓口の常駐 AI に伝えた仕事について、複数の端末での実行・進捗・成果物と、本人の判断が必要な項目を一か所で追うための Hub です。人が通常のタスク設定を手入力する設計ではありません。[運用フローと責務](docs/architecture/overview.md#通常の運用と責務)

- **ローカル Hub** と設定済みの **Tailscale IPv4 の閲覧入口**では、`/` から合成データの概要 `/project/` を開きます。端末・作業管理 `/management` は localhost 限定です。通常起動の閲覧画面から台帳は更新できません。[起動・停止と確認手順](docs/runbooks/local-operations.md)
- **プロジェクト概要デモ**では、架空データで進捗、PR・CI 表示、模擬レビューを試せます。[デモの操作と検証](project-overview/README.md)
- **GitHub App の接続検証**は、運用担当者が別途行った読み取り専用の確認です。CLI はレビュー中の [PR #22](https://github.com/Xpotato1024/Xpotato-Hub/pull/22) にあり、概要画面への接続は未実施です。[検証結果](docs/architecture/overview.md#github-app-の読み取り専用検証)

[Cloudflare ステージングの構成テンプレートとローカル検証](infra/cloudflare/staging/README.md)

## デモを起動する

Node.js 24 を使い、リポジトリのルートから実行します。個人原本や Tailscale の設定は不要です。

```sh
cd project-overview
node server.mjs
```

既定では [http://127.0.0.1:4173/](http://127.0.0.1:4173/) で開けます。終了は Ctrl+C です。ビルド済み CSS を同梱しているため、起動に `npm install` は不要です。CSS を再生成するときは、先に `npm ci` を実行します。[CSS の再生成と検証](project-overview/README.md#検証とスタイル)

## 台帳の保守（現行実装）

個人原本は Git 管理外の `runtime/data/tasks.json` です。更新時のバックアップは `runtime/data/backups` に保存されます。以下は従来の保守手順です。通常の委譲・実行経路とは区別します。[タスクの更新手順](docs/runbooks/task-updates.md)

ローカル Hub の実装は `apps/local-hub/` にあり、リポジトリ直下の `server.mjs` と `tailnet-view.mjs` から起動できます。編集は localhost、既存の Tailscale IPv4 経由のアクセスは ACL に従う閲覧専用です。[責務別のリポジトリ構成](docs/architecture/repository-layout.md)

旧タスクデスクは廃止しました。概要は合成データで動作し、原本タスクの検索・追加・編集や実行台帳の操作は提供しません。原本の更新には既存の localhost API または CLI を使います。[タスクの更新手順](docs/runbooks/task-updates.md)

実行台帳では、実行の登録、進捗、結果、本人による確認を、タスクの業務状態と分けて記録します。[実行台帳の操作・回復](docs/runbooks/execution-ledger.md)

構成、設計判断、過去の検証記録は [文書一覧](docs/README.md) を参照してください。

## Windows にインストールする

Windows x64 では通常ユーザーとして GUI または PowerShell からインストールできます。セットアップを実行するたびに、利用者が Apache License 2.0 への同意を明示します。[Windows セットアップ手順](scripts/distribution/windows/README.md#インストールと起動)

## ライセンス

Hub 本体は [Apache License 2.0](LICENSE) で提供します。著作権表示と同梱コンポーネントのライセンスは、それぞれ [NOTICE](NOTICE) と [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md) を参照してください。
