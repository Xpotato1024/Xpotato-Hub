# Windows x64 MSIX 実ランタイムの配置

Hub SEA の `hubAssets` と Runner SEA の `runnerAssets` を参照し、既存ソースの相対パスを保って一つのパッケージルートに配置します。Hub は同梱の `hub-entry.mjs` から既存の `createServer` を呼び出し、実際の `public/` と `project-overview/` を配信します。Hub の編集用 JSON はパッケージ外の既存ファイルを明示します。Runner の入口は既存の `apps/local-runner/cli.mjs` です。どちらも同梱の通常版 `bin/node.exe` で起動するため、実行時にソースを一時展開する SEA ランチャーは不要です。

この配置はループバックの Hub と既存 Runner CLI の検証用です。Hub の起動アダプターはインストール済みプロバイダーの選択や登録済み Runner ブリッジを初期化しません。Runner の設定、資格情報、実行履歴、プロバイダー本体は収集しません。検証用の設定とデータはパッケージ外の承認済み fixture に置きます。

## 配置の確認

Node.js 26 で、承認済みの完全なコミット ID を指定します。`--inspect` はコミットの Git blob から実アセットを読み取り、このビルダーに付属する Hub 起動アダプターを加えて、相対パスと SHA-256 を標準出力へ出します。作業ツリーのアプリファイルと外部ランタイムは読み込みません。ビルド定義は指定コミットの JavaScript として評価するため、信頼済みのコミットを指定します。

```powershell
node --experimental-vm-modules scripts/distribution/windows/msix-payload/build.mjs --revision <full-commit> --inspect
node --test scripts/distribution/windows/msix-payload/build.test.mjs scripts/distribution/windows/msix-payload/boot.test.mjs
```

テストはルートの `node --test` でも検出されます。コミット済みビルド定義の評価と静的 import の検査を行うテストは、VM モジュールを有効にした子プロセスで実行します。

未署名の配置 fixture を生成するには、`--inspect` を `--unsigned-fixture-dir <承認済み fixture ルート直下の未作成の絶対ディレクトリ>` に置き換えます。`--node`、`--node-sha256`、`--node-license`、`--node-license-sha256` に、同一の公式 Node.js 26 Windows x64 配布物から事前確認したファイルの絶対パスと SHA-256 を渡します。起動アダプターを含む全入力が指定コミット、Git インデックス、作業ツリーで一致してから出力します。生成物は `payload-manifest.json` を含むディレクトリです。Windows が保護するインストールルートになるのは MSIX に収録して登録した後です。

## ネイティブ起動アダプター

候補の [AppxManifest.xml](AppxManifest.xml) は HubBoot.exe と RunnerBoot.exe を登録します。[boot.cpp](boot.cpp) を x64 の MSVC と Windows SDK で 2 回コンパイルし、両 exe を上記の配置ルートに置きます。コンパイル時の `XPOTATO_MSIX_PUBLISHER_ID` は承認済み発行元に対応する Windows の 13 文字の PublisherId です。マニフェストの `@PUBLISHER@` は同じ発行元の正確な発行者名を XML エスケープして置き換えます。マニフェストが指定するロゴ 3 ファイルを配置します。隔離試験には既存の [実行プローブの単色ロゴ](../msix-probe/build.mjs) を使えます。

MSVC の x64 開発環境で、絶対パスの `$source`、`$layout`、`$buildDir` と承認済みの `$publisherId` を指定します。

```powershell
cl.exe /nologo /std:c++17 /W4 /WX /O2 /MT /EHsc "/DXPOTATO_MSIX_PUBLISHER_ID=$publisherId" /DXPOTATO_MSIX_HUB "/Fo$buildDir\HubBoot.obj" "/Fe$layout\HubBoot.exe" "$source\boot.cpp"
cl.exe /nologo /std:c++17 /W4 /WX /O2 /MT /EHsc "/DXPOTATO_MSIX_PUBLISHER_ID=$publisherId" "/Fo$buildDir\RunnerBoot.obj" "/Fe$layout\RunnerBoot.exe" "$source\boot.cpp"
```

起動アダプターは OS が返すパッケージファミリー名を発行元まで照合し、OS が返すインストールルートと自身の配置を確認します。Node、エントリファイル、子プロセスの作業ディレクトリはその正規の配置ルートから求めます。子プロセスの環境は OS から取得した Windows ディレクトリと固定のコンパイルキャッシュ無効化設定で構成します。起動元の環境変数を引き継がず、Node のグローバルモジュール検索も無効にします。

インストール済みアプリを起動する試験器に、次の引数を渡します。パスに空白がある場合も JSON ファイル名全体を一つの引数として渡します。

```text
Hub    --data "<fixture-tasks.json の絶対パス>"
Runner --help
Runner "<fixture-runner.json の絶対パス>" fingerprint
```

Hub にはパッケージ外のローカルディスクにある合成タスク JSON を明示します。Hub はループバックの空きポートを使用し、コンソールに `/project/` の URL を表示します。Runner を引数なしで起動した場合は `--help` を表示します。`fingerprint` には合成設定と試験専用の証明書・鍵を使います。このコマンドは証明書の指紋を表示して終了します。

## GitHub Actions の未署名パッケージ検証

[Windows MSIX runtime](../../../../.github/workflows/windows-msix-runtime.yml) は対象の配布ファイルとランタイムソースを変更した PR を、GitHub ホストの `windows-2025` で最大 8 分間検証します。チェックアウトした `GITHUB_SHA` を対象に、公式 Node.js 26.14.0 Windows x64 の ZIP、`node.exe`、同梱ライセンスを [CI スクリプト](verify-ci.ps1) の SHA-256 で照合します。同じ検証済みの Node で単体テストと配置ビルダーを実行し、その実行ファイルを MSIX に同梱します。ルート CI の単体テストは従来どおり Node.js 24 で実行します。

CI 専用の合成発行者名を使い、Windows API が返すパッケージファミリーからコンパイル用の PublisherId を取得します。MSVC で 2 つの起動アダプターをコンパイルし、Windows SDK の MakeAppx で未署名の MSIX を作ります。合格条件は、実 Hub の HTML・CSS・JavaScript、Hub と Runner の入口、Node とライセンス、2 つの起動アダプターを含む全ファイルが検証済みの入力とバイト単位で一致することです。ZIP 内の余分な項目・重複項目、SEA 展開処理の参照、秘密鍵を含む入力は失敗にします。合格時は署名前に `MSIX_RUNTIME_UNSIGNED=PASS` と対象コミット、パッケージの SHA-256 を出力します。一時ディレクトリの削除結果はジョブの最後に記録します。

## 署名済みコピーのインストールと起動

[インストール検証](install-ci.ps1) は未署名 MSIX のコピーに、ホストランナー内で作成した試験専用の自己署名証明書で署名します。元のパッケージと署名済みコピーの SHA-256、発行者名、証明書の拇印を記録します。公開証明書だけをランナーの `TrustedPeople` に一時登録し、署名を検証してから CI アカウントにインストールします。

昇格済みの CI 呼び出し元から Windows の `IApplicationActivationManager` で登録済みのアプリを起動し、アプリのパッケージ ID、実行ファイルのパス、ユーザー SID を確認します。Hub は合成タスクを読み、所有する Node プロセスがループバックで待ち受けていることを確認します。`/project/` と `/project/styles.css` の応答はビルド入力とバイト単位で照合し、`/api/tasks` は試験タスク ID と照合します。Runner の `--help` と `fingerprint` は終了コードを別々に記録し、標準出力の表示内容は未確認と記録します。

起動と待機には時間制限を設け、確認できた試験プロセスを停止してから同じアカウントで完全名を指定して登録を解除します。パッケージ、信頼ストアの証明書、署名証明書と CNG 鍵、一時ディレクトリの削除結果を記録します。

## 標準ユーザーで残る検証

既存の [ネイティブ MSIX プローブ](../msix-probe/README.md) で標準ユーザーのインストールと削除は確認済みです（CI 48060922688）。別のヘッドレス標準ユーザー試験では `CoCreateInstance` が `0x80070005` を返しました（CI 48059056098）。実ランタイムの標準ユーザー起動は未確認です。

別途承認した試験では、同じ標準ユーザーでアプリを対話起動し、実 Hub の `/project/`、`/project/styles.css`、fixture の `/api/tasks` と、実 Runner の `--help` に続く合成設定での `fingerprint` を確認します。Node とアプリファイルの読取り元が OS 管理ルートであり、ユーザー一時領域からのアプリコード読込み・展開がなく、標準ユーザーがインストールルートを変更できないことを確認します。試験後は同じアカウントで登録を削除します。
