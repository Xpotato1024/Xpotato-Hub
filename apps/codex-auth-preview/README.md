# Codex モバイル認証の試用

Windows ホストの専用 Codex プロファイルを、所有者がスマホから認証するための試用入口です。対象は起動時に固定します。[オンボーディング設計](../../docs/architecture/runner-onboarding.md)

## ホスト側で起動する

Node.js 22 以上を使用します。配布元と SHA-256 を確認した公式 Windows 版 `codex.exe` を指定します。対象プロトコルは Codex CLI 0.172.0 のスキーマと照合済みです。専用プロファイルには、この試用専用に用意した空のローカルディレクトリを指定します。試用後の再認証には同じ専用ディレクトリを使います。既存の Runner や通常の `CODEX_HOME` から認証ファイルを移す必要はありません。

リポジトリのルートからホスト管理者が以下を設定します。接続キーはパスワード管理ツール等で生成した 43 文字のランダムな英数字・`_`・`-` を使い、所有者と安全な別経路で共有します。キーはマスク付きプロンプトに入力します。コマンド引数、URL、ファイル、チャットに記載しないでください。

```powershell
$env:HUB_CODEX_AUTH_EXE = '<確認済みの公式 codex.exe の絶対パス>'
$env:HUB_CODEX_AUTH_SHA256 = '<承認した公式バイナリの SHA-256>'
$env:HUB_CODEX_AUTH_HOME = '<試用専用の既存ディレクトリの絶対パス>'
$env:HUB_CODEX_AUTH_TARGET = 'LLM-01 / Codex モバイル試用'
$env:HUB_CODEX_AUTH_OWNER = '<所有者の正確な Tailscale ログイン名>'
$env:HUB_CODEX_AUTH_ORIGIN = 'https://device.example.ts.net:8443'
$env:HUB_CODEX_AUTH_PORT = '4186'
$env:HUB_CODEX_AUTH_KEY = Read-Host -MaskInput '所有者の接続キー'
try {
    node apps/codex-auth-preview/server.mjs
} finally {
    Remove-Item Env:HUB_CODEX_AUTH_KEY -ErrorAction SilentlyContinue
}
```

ポートの既定値は `4186` で、待受先は `127.0.0.1` 固定です。公開担当は、試用専用の HTTPS オリジンのルートを Tailscale Serve で `http://127.0.0.1:4186` に転送し、所有者だけが到達できることと、非所有者の拒否を実機で確認します。Cookie はポートで分離されないため、同じホスト名で運用する他の HTTPS サービスも信頼できるものに限ります。既存 Hub の入口との同一オリジン共有や Funnel は使用しません。[Tailscale Serve の所有者ヘッダー](https://tailscale.com/docs/features/tailscale-serve#identity-headers)

## スマホで確認する

1. 所有者が指定された HTTPS URL を開き、接続キーを一度だけ入力します。キーの受付は起動から 15 分以内で、誤入力 5 回で終了します。所有者セッションは 30 分間です。受付終了後に接続し直す場合は、ホスト側で新しいキーを設定して起動し直します。
2. 「認証状態を確認」を押します。ログインが必要なら、対象表示を確認して「デバイスコードを発行」を押します。保存済みの ChatGPT 認証がある場合は、必要なときだけ「再認証のコードを発行」を押します。
3. 「OpenAI 公式ページを開く」から本人がログインし、コードを入力します。認証画面に戻ると同じ試行の完了通知と Codex の状態確認が反映されます。コード表示は最長 10 分です。先に終える場合は「取り消す」を押します。
4. 試用後は公開担当が専用の Serve 設定を解除し、ホストの待受を Ctrl+C で終了します。Codex が専用ディレクトリに保存した認証は、次回も同じプロファイルで使用できます。

画面には認証状態と有効期間中のデバイスコードだけを返します。サービスはコードや応答を保存せず、プロファイルの認証ファイルを開きません。Codex は独自のプロファイル管理用ファイルを作ることがあります。試用の成功判定は認証確認までです。

## 検証

```powershell
node --test apps/codex-auth-preview/server.test.mjs
```

偽の子プロセスと Node.js の HTTP パーサーで、ブラウザー用の入口から認証状態の遷移を検証します。ループバック TCP が許可された環境では、`HUB_CODEX_AUTH_TEST_TCP=1` を設定して同じテストを実ソケット経由で実行できます。実 Codex のログインと Tailscale 越しのスマホ試験は公開担当と所有者が行います。
