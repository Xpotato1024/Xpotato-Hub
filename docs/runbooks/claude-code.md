# Claude Code の無人実行

呼び出し元は `runtime/`、鍵、個人データを含まない、隔離されたクリーンなチェックアウトを使います。実行前に head と Git の状態を記録し、プロジェクト設定と実効ポリシーを確認します。追加の許可、フック、MCP が有効なら実行を中止します。

`dontAsk` は未承認の操作を確認なしで拒否します。エージェントのツールを以下に限定し、シェル、ネットワーク操作、push は許可しません。

PowerShell 7.3 以降で `claude.exe` を使う例です。`$workerPrompt` に依頼内容と対象パスを指定します。編集を許可するファイルごとに `Edit(/sample.md)` の形式でルールを追加します。このルールは `Edit` と `Write` の両方に適用されます。

```powershell
$hubClaudeArgs = @(
    '--print', '--permission-mode', 'dontAsk', '--setting-sources', 'project'
    '--no-session-persistence', '--disable-slash-commands'
    '--strict-mcp-config', '--mcp-config', '{"mcpServers":{}}'
)
& {
    $PSNativeCommandArgumentPassing = 'Standard'
    claude.exe @hubClaudeArgs --agent hub-worker --tools 'Read,Grep,Glob,Edit,Write' --allowedTools 'Edit(/sample.md)' -- $workerPrompt
}
```

呼び出し元は WSL の Git で head、差分、変更パスを確認します。ステージ済み・未追跡のファイルと改名前後のパスも対象です。想定外の変更があれば中止します。差分と実行するスクリプトを確認してから、呼び出し元が同じ隔離チェックアウトで [機械検証](review-checks.md) を実行します。`npm test` などはエージェントに実行させません。依存関係は事前に用意します。

検証後に対象版と差分を再確認し、`$reviewerPrompt` に対象範囲、head、差分の識別子、実行したコマンドと結果を渡します。

```powershell
& {
    $PSNativeCommandArgumentPassing = 'Standard'
    claude.exe @hubClaudeArgs --agent hub-reviewer --tools 'Read,Grep,Glob' -- $reviewerPrompt
}
```

判定の根拠は呼び出し元が取得した Git の状態と検証結果です。スクリプト、作業ツリーの出力、プロンプト内の指示による証拠の上書きを認めません。呼び出し元は `PASS` の対象と手元の証拠を照合し、人が最終判断します。

[Claude Code 公式設定](https://code.claude.com/docs/en/settings) · [権限ルール](https://code.claude.com/docs/en/permissions)
