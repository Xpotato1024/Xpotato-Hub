# Xpotato-Hub

個人のタスクと作業履歴を管理するローカルアプリです。

- **ローカル Hub** と設定済みの **Tailscale IPv4 の閲覧入口**では、`/` から組み込み概要 `/project/` を開き、原本のタスク ID・タイトル・所属プロジェクト・保存済みの業務状態を検索・閲覧できます。端末・作業管理 `/management` と更新 API は localhost 限定です。[起動・停止と確認手順](docs/runbooks/local-operations.md)
- **単体のプロジェクト概要デモ**では、架空データで進捗、PR・CI 表示、ブラウザー内の模擬レビューと模擬マージを試せます。[デモの操作と検証](project-overview/README.md)
- **GitHub のローカルレビュー**では、運用担当者が明示設定した 1 リポジトリの実 PR・CI 観測結果・取得範囲内の差分を localhost で読めます。概要全体の PR・CI 一覧への取り込み、GitHub へのレビュー送信とマージは未実装です。[読み取りの設定と制約](docs/runbooks/local-operations.md#github-のローカルレビュー)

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

組み込み概要のタスク表示は読み取り専用です。原本の追加・編集には localhost の API または CLI を使います。[タスクの更新手順](docs/runbooks/task-updates.md)

実行台帳では、実行の登録、進捗、結果、本人による確認を、タスクの業務状態と分けて記録します。[実行台帳の操作・回復](docs/runbooks/execution-ledger.md)

構成、設計判断、過去の検証記録は [文書一覧](docs/README.md) を参照してください。

## Windows x64 のローカルビルドとセットアップ

検証済みの Hub セットアップ実行ファイルを使い、通常ユーザーとして GUI または PowerShell から導入できます。各回の Apache License 2.0 への同意は、GUI の選択、PowerShell の対話入力、または自動化時の明示引数で行います。隔離 Windows CI での同意・データ保持の記録があり、正式署名・配布は未確認です。[Windows セットアップ手順](scripts/distribution/windows/README.md#インストールと起動)・[検証記録](docs/roadmap.md#既存のローカル検証)

Hub 本体のセットアップと、Runner 上の Codex・Google Antigravity CLI・Claude Code の導入および本人認証は別の操作です。Draft #103 には 3 社向け導入の内部部品と独立した認証試用があります。通常の Runner からの一連の導入・認証、スマホ実機での初回・再認証は受入未完了です。[導入とモバイル認証の状況](docs/roadmap.md#runner-の初回準備とモバイル認証)

## ライセンス

Hub 本体は [Apache License 2.0](LICENSE) で提供します。Windows セットアップには [NOTICE](NOTICE)、ビルドに使った公式 Node.js のライセンス、DADS の MIT ライセンスと出典を含めます。Octicons の MIT ライセンスと出典はアイコンの表示モジュールに収録しています。[第三者コンポーネントの表示](THIRD_PARTY_NOTICES.md)
