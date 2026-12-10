# Local Windows x64 executable

Build from this checkout on Windows x64 with an official Node.js 26 build that supports `node --build-sea`. Pass the absolute path to an existing directory outside the checkout. The build creates `xpotato-hub.exe` and refuses to replace an existing file. This is an unsigned local build. The app's `npm test` workflow still runs on Node.js 24.

```powershell
node scripts/distribution/build.mjs C:\local-builds\hub
& C:\local-builds\hub\xpotato-hub.exe init --data C:\hub-work\tasks.json
& C:\local-builds\hub\xpotato-hub.exe --data C:\hub-work\tasks.json --port 4317
```

On first run, use `init --data` with the absolute path to a new file in an existing directory. In the example, `C:\hub-work` must already exist. The command writes a blank Hub JSON v1 file with UTC timestamps and exits without starting HTTP. It refuses existing destinations, including symbolic links. If you already have a valid Hub JSON file, use its path directly in the Web command.

The executable embeds the same server and web assets used by the source app. It runs without an installed Node.js runtime. The Web command requires an explicit, existing Hub JSON file. The local task and execution APIs use that file and the app's normal backup behavior. The listener binds to `127.0.0.1`. The URL printed on stdout opens the synthetic overview at `/project/`, and the root URL redirects there. Management remains available at `/management`. Press Ctrl+C to stop and remove the unpacked application files.

## バックアップからのタスク復旧

`recover-snapshot` の `--from` には、ドライブ文字で始まる Windows の絶対パスを指定します。コマンドは割り当てられたネットワークドライブを区別しないため、操作者が信頼できるローカルファイルを選んでください。入力は BOM なしの UTF-8 で保存された Hub JSON v1 スナップショット（通常ファイル、最大 16 MiB）です。スナップショットからタスクの ID、タイトル、プロジェクトを取り出します。状態は未確認、担当は未割当に戻ります。履歴、レビューリンク、実行許可、割当、ディスパッチ情報、認証情報は復旧結果に引き継ぎません。論理レシートのバックアップはレシート確認用で、このコマンドの入力にはタスクを含むスナップショットが必要です。

```powershell
& C:\local-builds\hub\xpotato-hub.exe recover-snapshot --from C:\hub-work\backups\revision-42-example.json
```

全件の検証に成功した場合だけ、標準出力に Hub JSON を出力します。コマンドによるファイル書き込み、設定変更、HTTP 起動はありません。出力を確認し、自分で選んだ新規ファイルに BOM なしの UTF-8 で保存してから、通常の `--data` にそのファイルを指定してください。実行ファイルでの復旧テストは、`HUB_SEA_TEST_EXE` を設定して `node --test scripts/distribution/recover-snapshot.test.mjs` を実行します。

## バックアップの検証

`xpotato-hub.exe backup preview WORKSPACE_ID` に対象のワークスペース ID を必ず指定し、標準入力に正規形式の UTF-8 JSON を渡します。データベースは変更せず、検証結果と件数のみを出力します。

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

```powershell
node --test scripts/distribution/sea.test.mjs
```
