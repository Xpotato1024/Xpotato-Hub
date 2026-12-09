# Local Windows x64 executable

Build from this checkout on Windows x64 with an official Node.js 26 build that supports `node --build-sea`. Pass the absolute path to an existing directory outside the checkout. The build creates `xpotato-hub.exe` and refuses to replace an existing file. This is an unsigned local build. The app's `npm test` workflow still runs on Node.js 24.

```powershell
node scripts/distribution/build.mjs C:\local-builds\hub
& C:\local-builds\hub\xpotato-hub.exe init --data C:\hub-work\tasks.json
& C:\local-builds\hub\xpotato-hub.exe --data C:\hub-work\tasks.json --port 4317
```

For an installer build, use the [Windows release recipe](windows/README.md). It stages the verifier and passes `--passkey-verifier-dir <absolute-directory>` to this builder. The local command above requires no npm packages.

On first run, use `init --data` with the absolute path to a new file in an existing directory. In the example, `C:\hub-work` must already exist. The command writes a blank Hub JSON v1 file with UTC timestamps and exits without starting HTTP. It refuses existing destinations, including symbolic links. If you already have a valid Hub JSON file, use its path directly in the Web command.

The executable embeds the same server and web assets used by the source app. It runs without an installed Node.js runtime. The Web command requires an explicit, existing Hub JSON file. The local task and execution APIs use that file and the app's normal backup behavior. The listener binds to `127.0.0.1`. The URL printed on stdout opens the synthetic overview at `/project/`, and the root URL redirects there. Management remains available at `/management`. Press Ctrl+C to stop and remove the unpacked application files.

## Windows 版で使えるレビュー機能

Web 版では、明示設定したリポジトリのローカルレビュー画面、レビュー受付、修正検証を利用できます。登録 Runner への修正送出には、[登録 Runner の設定](../../apps/local-runner/README.md#レビュー受付台帳との連携)と、以下のローカル起動設定が必要です。

- `HUB_REVIEW_REGISTERED_PORT` に修正専用 HTTPS ポート
- `HUB_REVIEW_REGISTERED_TLS_KEY` と `HUB_REVIEW_REGISTERED_TLS_CERT` に既存のサーバー鍵と証明書の絶対パス

通常起動では修正専用リスナーは無効です。設定が揃うと Hub は Web と修正専用 mTLS の両方の待受先を表示します。どちらも `127.0.0.1` に固定されます。設定が不完全なら終了コード `1` で終了します。Hub の定期確認の対象は、明示送出されレビュー台帳に予約された登録修正の試行です。修正専用リスナーは通常作業の取得・開始・結果受理を拒否します。Runner 側の設定と合成検証は [Windows x64 Runner の単体ビルド](runner/README.md) を参照してください。

## 配備済み Windows 環境でのプロバイダー連携

通常版の配置先にある `xpotato-hub.exe provider` は、Windows が解決した `LocalApplicationData\Xpotato\data\hub\tasks.json` を使用します。ポートは通常と同じ `4317` で、必要なら `--port` で指定できます。Web と登録 Runner の mTLS は既存の共通起動処理でループバックに待ち受けます。Runner 側の経路は登録確認、プロバイダー観測、既存の Codex ログイン交換に限ります。通常ショートカットの起動方法は [Windows ユーザー単位インストール](../../docs/decisions/ADR-0111-windows-user-installation.md) を参照してください。

### 配備元と起動側の境界

1. 配備元は対象 Windows ユーザーの既知フォルダーを使い、`Xpotato\hub\provider-owner-binding.json` に既存の登録先を設定します。選択ファイルと親ディレクトリは対象 SID が所有し、継承を無効にした正規 DACL を持つ必要があります。既存の検査は固定ローカルボリューム上でルートまでの所有者・ACE・再解析点を検証します。
2. 配備元と Hub に既存の `HUB_REVIEW_REGISTERED_QUEUE_DB`、`HUB_REVIEW_REGISTERED_RUNNER`、`HUB_REVIEW_REGISTERED_FINGERPRINT` を同じ値で渡します。配備元は対象ユーザーとして `node scripts/distribution/windows/write-provider-launch-record.mjs --grant-owner <既存の付与者 ID>` を実行します。コマンドは OS 由来の SID と保護済み選択ファイルを読み、既存キューを読み取り専用で開いて、承認済みかつ有効な端末・プロファイル・証明書の組とキュー ID を照合します。
3. 配備元は終了コード 0 の標準出力を UTF-8 バイト列として受け取り、対象 SID が所有する `Xpotato\hub\provider-authority\provider-launch.json` として保護済みディレクトリ内に原子的に公開します。ディレクトリとレコードには継承を無効にした正規 DACL が必要です。保護済みのキュー本体・SQLite サイドカー、既存の `provider-setup-grants.json`、既存 TLS 鍵・証明書と所有者キーの配布も配備元が担います。再配備時は Hub を停止し、更新後に起動します。
4. Hub に既存の `HUB_REVIEW_REGISTERED_PORT`、`HUB_REVIEW_REGISTERED_TLS_KEY`、`HUB_REVIEW_REGISTERED_TLS_CERT` と `HUB_CODEX_LOGIN_OWNER_KEY` を渡します。Hub は保護済みレコードを読んだ後、mTLS リスナーに使うキュー自体の ID と現行の登録状態を確認してから待ち受けます。プロバイダー操作は既存の証明書指紋、所有者キー、同一 Origin、対象・操作別の期限付き承認に従います。

ホスト CI のボリュームルートには、既存の検査が信頼する SID に該当しない所有者、信頼対象外の子ディレクトリ作成 ACE と継承可能な書き込み ACE がありました。いずれも検査の拒否条件です。通常の Inno はユーザー権限で導入するため、この祖先を変更できません。同じボリュームの Program Files へ移してもルートの検査は残ります。MSIX の OS 管理ルートは同梱コードを保護しますが、外部の選択ファイル、承認原本、キューへのアクセス条件は配備に依存します。既存の条件を満たす Windows 環境が配備の前提です。[Inno CI の診断](https://github.com/Xpotato1024/Xpotato-Hub/actions/runs/48094503105/job/147576824595) · [MSIX の受入条件](../../docs/decisions/ADR-0119-msix-owner-runner-watch.md)

隔離検証は `node --test test/provider-startup.test.mjs test/provider-launch-record-data.test.mjs` で再現できます。SEA 入口から共通起動までの順序、配備レコードの生成と読取り、登録キュー不一致時の停止、および合成証明書を使用した mTLS 経路を確認します。対象 Windows プロファイルの ACL、SQLite の実ファイル、実インストールは配備時の検証対象です。

## 本人の一言を起票候補に保存する

Hub の所有者が、本人だけが利用できるローカルセッションから `intake` を直接実行します。`$inbox` には、既に Windows ACL で保存ファイルごと保護されている非公開ディレクトリの絶対パスを指定します。公開配下や共有フォルダーは使わず、CLI や保存先へのアクセスをアダプターや Runner に委任しないでください。CLI は ACL を検査・変更しません。

```powershell
$hub = 'C:\local-builds\hub\xpotato-hub.exe'
$inbox = 'C:\hub-private\intake'
$receipt = 'Revise the synthetic setup guide' | & $hub intake capture $inbox synthetic-1 | ConvertFrom-Json
& $hub intake get $inbox $receipt.candidate.candidateId
```

`capture` は標準入力から UTF-8 の一行を読みます。上限は末尾の改行一つを除いて 500 バイトです。応答が得られないときは同じ保存先・コマンド ID・本文で再送すると、再起動後も同じ候補を返します。別件には新しいコマンド ID を使います。`get` は候補 ID で本人の候補を照会します。応答の JSON には本文が含まれるので、非公開として扱ってください。

保存先は指定したディレクトリの `intake.sqlite` です。`--data` の指定は不要です。Web サーバーや Runner を起動せず、外部サービスにも接続しません。終了コードは成功が `0`、入力形式の誤りが `2`、未登録・競合・保存先の異常が `1` です。

## ローカルの読み取り専用 MCP

対応する MCP クライアントの設定で、同じ `xpotato-hub.exe` をローカルの stdio サーバーとして登録します。`--data` には既存の Hub JSON ファイルの絶対パスを指定します。アクセスを許可するタスクの ID を完全一致で指定し、複数の場合は `--task-id` を繰り返します。

```json
{
  "mcpServers": {
    "xpotato-hub": {
      "command": "C:\\local-builds\\hub\\xpotato-hub.exe",
      "args": ["mcp", "--data", "C:\\hub-work\\tasks.json", "--task-id", "task-123"]
    }
  }
}
```

MCP は標準入出力で通信します。HTTP リスナーは起動せず、読み取り専用で動作します。認証情報は不要です。標準入力が閉じると、展開したアプリケーションファイルを削除して終了します。ローカル API と MCP は明示したローカル Hub JSON を参照します。ローカル概要は指定した Hub JSON のタスクを表示します。

## 実行ファイルのテスト

`HUB_SEA_TEST_EXE` に実行ファイルの絶対パスを設定します。`init` のテストでは、絶対パスへの新規作成、引数や作成先が不正な場合の拒否、同じパスで再実行しても内容が変わらないこと、作成したファイルを Web で開けることを確認します。既存のテスト用 Hub JSON を使う追加の HTTP スモークテストには `HUB_SEA_TEST_DATA` を設定します。MCP の通信テストには `HUB_SEA_TEST_MCP_DATA` に、ワークフローがなく、異なる ID のタスクをちょうど 2 件含む有効な合成 Hub JSON を指定します。MCP テストはそのコピーを使い、公開ツールが `hub_tasks_list` のみで、空の引数 `{}` で呼び出すと許可した 1 件が実行状態 `unregistered` で返ることを確認します。許可範囲外の ID や存在しない ID を引数に渡した呼び出しと、更新の試行が拒否されることも確認します。

`intake` のテストには `HUB_SEA_TEST_EXE` と非公開の Windows 一時ディレクトリを使います。同じ保存先とコマンド ID で実行ファイルを起動し直して再送・照会し、候補と受付記録が各 1 件であることを確認します。

```powershell
node --test scripts/distribution/sea.test.mjs
```
