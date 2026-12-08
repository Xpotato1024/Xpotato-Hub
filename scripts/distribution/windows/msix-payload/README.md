# Windows x64 MSIX 実ランタイムの配置

Hub SEA の `hubAssets` と Runner SEA の `runnerAssets` を参照し、既存ソースの相対パスを保って一つのパッケージルートに配置します。Hub は同梱の `hub-entry.mjs` から既存の `createServer` を呼び出し、実際の `public/` と `project-overview/` を配信します。Hub の編集用 JSON はパッケージ外の既存ファイルを明示します。Runner の入口は既存の `apps/local-runner/cli.mjs` です。どちらも同梱の通常版 `bin/node.exe` で起動するため、実行時にソースを一時展開する SEA ランチャーは不要です。

この配置はループバックの Hub と既存 Runner CLI の検証用です。Hub の起動アダプターはインストール済みプロバイダーの選択や登録済み Runner ブリッジを初期化しません。Runner の設定、資格情報、実行履歴、プロバイダー本体は収集しません。検証用の設定とデータはパッケージ外の承認済み fixture に置きます。

## 配置の確認

Node.js 26 で、承認済みの完全なコミット ID を指定します。`--inspect` はコミットの Git blob から実アセットを読み取り、このビルダーに付属する Hub 起動アダプターを加えて、相対パスと SHA-256 を標準出力へ出します。作業ツリーのアプリファイルと外部ランタイムは読み込みません。ビルド定義は指定コミットの JavaScript として評価するため、信頼済みのコミットを指定します。

```powershell
node --experimental-vm-modules scripts/distribution/windows/msix-payload/build.mjs --revision <full-commit> --inspect
node --test scripts/distribution/windows/msix-payload/build.test.mjs
```

テストはルートの `node --test` でも検出されます。コミット済みビルド定義の評価と静的 import の検査を行うテストは、VM モジュールを有効にした子プロセスで実行します。

未署名の配置 fixture を生成するには、`--inspect` を `--unsigned-fixture-dir <承認済み fixture ルート直下の未作成の絶対ディレクトリ>` に置き換えます。`--node`、`--node-sha256`、`--node-license`、`--node-license-sha256` に、同一の公式 Node.js 26 Windows x64 配布物から事前確認したファイルの絶対パスと SHA-256 を渡します。起動アダプターを含む全入力が指定コミット、Git インデックス、作業ツリーで一致してから出力します。生成物は `payload-manifest.json` を含むディレクトリです。Windows が保護するインストールルートになるのは MSIX に収録して登録した後です。

起動アダプターが実行するコマンドの形は次のとおりです。実際には先頭の三つのパッケージ内パス（Node、Hub、Runner）をすべて同じパッケージルートから絶対パスに解決します。

```text
bin\node.exe hub-entry.mjs --data <fixture-tasks.json の絶対パス> --port 0
bin\node.exe apps\local-runner\cli.mjs <fixture-runner.json の絶対パス> fingerprint
```

## 実インストールの次の検証

既存の [ネイティブ MSIX プローブ](../msix-probe/README.md) で標準ユーザーのインストールと削除は確認済みです（CI 48060922688）。同じ標準ユーザーの対話セッションでの起動と、この実ランタイムのインストール後の実行は未確認です。

次に、隔離 Windows x64 デスクトップ用に、パッケージルートを OS から取得する固定のネイティブ起動アダプターを追加します。AppxManifest の `Executable` はこのアダプターを指し、アダプターは同じルートの `bin\node.exe` に固定の Hub または Runner エントリを渡します。Node 起動前に子プロセスの環境を必要な OS 変数に絞り、`NODE_OPTIONS`、`NODE_PATH`、コンパイルキャッシュとカバレッジ指定を継承させません。ユーザー入力は fixture のデータ引数として別に渡します。既存 Inno Setup の導入・設定とプロバイダー権限はこの試験の対象外です。

別途承認した試験では、同じ標準ユーザーでアプリを対話起動し、実 Hub の `/project/`、`/project/styles.css`、fixture の `/api/tasks` と、実 Runner の `--help` に続く合成設定での `fingerprint` を確認します。Node とアプリファイルの読取り元が OS 管理ルートであり、ユーザー一時領域からのアプリコード読込み・展開がなく、標準ユーザーがインストールルートを変更できないことを確認します。試験後は同じアカウントで登録を削除します。
