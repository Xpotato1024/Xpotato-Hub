# Codex モバイル認証の試用

Windows ホストの専用 Codex プロファイルを、所有者がスマホから認証するための試用入口です。対象は起動時に固定します。[オンボーディング設計](../../docs/architecture/runner-onboarding.md)

## ホスト側で起動する

Node.js 22 以上を使用します。配布元と SHA-256 を確認した公式 Windows 版 `codex.exe` を指定します。対象プロトコルは Codex CLI 0.172.0 のスキーマと照合済みです。専用プロファイルには、この試用専用に用意した空のローカルディレクトリを指定します。試用後の再認証には同じ専用ディレクトリを使います。既存の Runner や通常の `CODEX_HOME` から認証ファイルを移す必要はありません。

リポジトリのルートからホスト管理者が共通の起動設定を指定します。

```powershell
$env:HUB_CODEX_AUTH_EXE = '<確認済みの公式 codex.exe の絶対パス>'
$env:HUB_CODEX_AUTH_SHA256 = '<承認した公式バイナリの SHA-256>'
$env:HUB_CODEX_AUTH_HOME = '<試用専用の既存ディレクトリの絶対パス>'
$env:HUB_CODEX_AUTH_TARGET = 'LLM-01 / Codex モバイル試用'
$env:HUB_CODEX_AUTH_OWNER = '<所有者の正確な Tailscale ログイン名>'
$env:HUB_CODEX_AUTH_ORIGIN = 'https://device.example.ts.net:8443'
$env:HUB_CODEX_AUTH_PORT = '4186'
```

ポートの既定値は `4186` で、待受先は `127.0.0.1` 固定です。公開担当は、試用専用の HTTPS オリジンのルート `/` を Tailscale Serve で `http://127.0.0.1:4186` に転送し、所有者だけが到達できることと、非所有者の拒否を実機で確認します。既存 Hub の入口との同一オリジン共有は禁止です。Funnel や LAN には公開しないでください。[Tailscale Serve の所有者ヘッダー](https://tailscale.com/docs/features/tailscale-serve#identity-headers)

### 接続キー方式（既定）

接続キーはパスワード管理ツール等で生成した 43 文字のランダムな英数字・`_`・`-` を使い、所有者と安全な別経路で共有します。キーはマスク付きプロンプトに入力します。コマンド引数、URL、ファイル、チャットに記載しないでください。Cookie はポートで分離されないため、同じホスト名で運用する他の HTTPS サービスも信頼できるものに限ります。

```powershell
$env:HUB_CODEX_AUTH_MODE = 'keyed'
$env:HUB_CODEX_AUTH_KEY = Read-Host -MaskInput '所有者の接続キー'
try {
    node apps/codex-auth-preview/server.mjs
} finally {
    Remove-Item Env:HUB_CODEX_AUTH_KEY -ErrorAction SilentlyContinue
}
```

### 接続キーなし（専用 Tailscale Serve のみ）

信頼できるユーザーとプロセスだけが動く専用ホストで、有効にする場合のみ指定します。プレビューはページと API の各リクエストで Serve が付与する `Tailscale-User-Login` を設定値と完全一致で照合します。同じホストで動く別のプロセスは、ループバックへ直接接続してこのヘッダーを偽装できます。信頼できないユーザーやプロセスと共有するホストでは、この方式を使わないでください。[Tailscale Serve の所有者ヘッダー](https://tailscale.com/docs/features/tailscale-serve#identity-headers)

```powershell
Remove-Item Env:HUB_CODEX_AUTH_KEY -ErrorAction SilentlyContinue
$env:HUB_CODEX_AUTH_MODE = 'serve-only'
try {
    node apps/codex-auth-preview/server.mjs
} finally {
    Remove-Item Env:HUB_CODEX_AUTH_MODE -ErrorAction SilentlyContinue
}
```

受付は起動から 30 分間です。ページの再表示では期限は延長されません。接続キーや Cookie は不要です。

## スマホで確認する

1. **コードを発行する前に**、ChatGPT 内のブラウザーから Safari アプリに切り替え、指定された試用 URL（例 `https://device.example.ts.net:8443/`）を開きます。接続キー方式では Safari でキーを一度だけ入力します。キーの受付は起動から 15 分以内で、誤入力 5 回で終了します。所有者セッションは 30 分間です。受付終了後に接続し直す場合は、ホスト側で新しいキーを設定して起動し直します。
2. 「認証状態を確認」を押します。ログインが必要なら、対象表示を確認して「デバイスコードを発行」を押します。保存済みの ChatGPT 認証がある場合は、必要なときだけ「再認証のコードを発行」を押します。
3. 「OpenAI 公式ページを開く」から本人がログインし、コードを入力します。Safari に別タブが開いたら、入力後に元の試用タブへ戻ります。キーなし方式でタブが見つからない場合は、Safari のアドレス欄から手順 1 と同じ試用 URL のルート `/` を開き直します。試行が続いていれば、同じコードと有効期限が表示されます。認証が済んでいれば、Codex の状態確認が反映されます。コード表示は最長 10 分です。先に終える場合は「取り消す」を押します。
4. 試用後は公開担当が専用の Serve 設定を解除し、ホストの待受を Ctrl+C で終了します。Codex が専用ディレクトリに保存した認証は、次回も同じプロファイルで使用できます。

デバイスコードは試行中だけメモリーに保持します。URL やブラウザーの永続ストレージには書き込みません。プレビューはプロファイルの認証ファイルを開きません。Codex は独自のプロファイル管理用ファイルを作ることがあります。試用の成功判定は認証確認までです。

## プロバイダーの認証方式

Codex は ChatGPT アカウント、Gemini は Google Antigravity CLI（`agy`）で使う Google アカウント、Claude は公式 Claude Code で使う Claude アカウントが既定です。Codex と Claude Code は対応する既存の公式 CLI を使い、任意導入は別途設計します。Codex の API 方式は方針だけを定義しており、この画面にキー入力や API 用の認証ルートはありません。[方式ごとの対応と公式資料](../../docs/architecture/runner-onboarding.md#プロバイダーごとの経路)

Claude と Gemini の案内には、起動時の `HUB_CODEX_AUTH_TARGET` の表示名を使います。表示名は端末とプロファイルの目印です。コマンドのコピーはログインを開始せず、接続先や実行権限を確認しません。

承認済みの対象 Runner と同じ実行環境（OS ユーザーとプロファイル、または専用 VM）で有効なログインを再利用します。作業ディレクトリを分けるだけなら再ログインは不要です。通常利用の Windows ユーザーから専用ユーザーや VM への資格情報のコピーは禁止です。未ログイン・期限切れを確認した場合、または本人が明示的に別のアカウントを選んだ場合だけ、画面の案内を開いて同じ実行環境で公式ログインを行います。状態が不明な場合は端末で確認します。

- **Claude**。まず対象 Runner の端末で `claude auth status` を実行し、Claude アカウントの状態を確認します。出力は端末内に留めます。ログインが必要な場合は `claude auth login` を使います。プレビュー上のログイン状態とサブスクリプションは未確認です。[Claude Code CLI リファレンス](https://code.claude.com/docs/en/cli-reference) · [Anthropic の認証・資格情報の利用条件](https://code.claude.com/docs/en/legal-and-compliance#authentication-and-credential-use)
- **Gemini**。照会を対象 Runner と同じ承認済み実行環境で設定していれば、まずクォータ照会で既存の Google アカウント認証を確認できます。設定不足や判定不能は未確認です。ログインが必要な場合は `agy acp --login` を使い、本人が公式ブラウザー画面で認証して同じ CLI の端末に確認コードを入力します。資格情報、トークン、確認コードは Hub に入力しません。[Antigravity CLI の ACP 手順](https://antigravity.google/docs/cli/acp/) · [認証と実行の受入チェック](../../docs/architecture/runner-onboarding.md#認証と実行の受入チェック)

Gemini のアカウント確認を使う場合は、ホスト側で検証済みの公式 `agy.exe` の絶対パスを `HUB_CODEX_AUTH_AGY_EXE`、公式配布物の SHA-512 を `HUB_CODEX_AUTH_AGY_SHA512` に設定します。所有者が「Google アカウントの認証状態を確認」を押した場合だけ、固定した実行ファイルで `agy usage --json` を実行します。認証の操作は本人が CLI 側で行い、試用画面はプロンプトを送信しません。[Antigravity CLI のクォータ照会](https://antigravity.google/docs/cli/commands/usage/)

Gemini と Claude の API キー確認を使う場合は、所有者が承認したキーをホスト側で `HUB_CODEX_AUTH_GEMINI_API_KEY` または `HUB_CODEX_AUTH_CLAUDE_API_KEY` として設定します。画面の「API キーで接続確認（任意）」を開き、対象の確認ボタンを押した場合だけ、対応する公式 API のモデル一覧を 1 件問い合わせます。応答は認証の状態だけを返します。キーを設定しても既定の方式は変わらず、アカウントを確認できない場合も API へ自動で切り替わりません。確認操作は推論や課金設定の変更を行いません。

所有者セッションの同一オリジン POST で、`/api/providers/gemini` と `/api/providers/claude` はアカウント方式を扱います。任意の API キー確認は末尾に `/api` を付けたルートで受け付けます。Gemini のアカウント照会は次の固定状態を返します。応答にクォータ値や CLI の生出力は含まれません。確認済みの表示はこの照会の結果を示し、権限の付与やタスク実行には使いません。

| `state` | `checked` | 意味 |
| --- | --- | --- |
| `setup-required` | `false` | ホスト設定が不足しているか、実行ファイルを検証できなかった |
| `auth-required` | `true` | CLI がログインを求めた |
| `account-verified` | `true` | CLI が Google アカウントのクォータを返し、モデルの実行を伴わない照会だと確認できた。独立したログインと実行権限は未確認 |
| `account-response-unverified` | `true` | 照会は終了したが、アカウントの認証は未確認 |
| `unavailable` | `false` | 照会結果を判定できなかった |

## ホスト側の診断出力（任意）

診断が必要な起動時だけ `$env:HUB_CODEX_AUTH_DIAGNOSTICS = '1'` を設定します。終了後は `Remove-Item Env:HUB_CODEX_AUTH_DIAGNOSTICS` で解除できます。既定では診断出力は無効です。有効にすると、プレビューの標準エラー出力に `phase`（処理段階）、`reason`（結果）、`atMs`（Unix エポックからのミリ秒）の JSON を 1 行ずつ出力します。試行ごとに最大 3 行、プレビューの起動ごとに最大 256 行で、上限に達すると出力を止めます。ブラウザーへの診断配信やプレビューによるログファイルの作成はありません。

| `reason` | 観測した結果 |
| --- | --- |
| `challenge-expired` / `owner-session-expired` | デバイスコードの有効期限、または所有者セッションの期限に到達した |
| `transport-failed` / `rpc-failed` | 子プロセスの起動・通信が失敗した（切断や RPC タイムアウトを含む）、または RPC を正常に完了できなかった |
| `provider-negative-completion` | 現在の試行に一致する失敗通知を受け取った |
| `provider-reported-success` | 現在の試行に一致する成功通知を受け取り、専用プロファイルの認証を確認する段階に進んだ |
| `local-auth-not-visible` / `auth-recognized` | 成功通知後の読み取りで ChatGPT 認証を確認できなかった、または確認できた |
| `challenge-ready` / `invalid-challenge` | コードの表示条件を満たした、またはアプリサーバーの応答が表示条件を満たさなかった |
| `check-finished` / `action-ineligible` / `cancelled` | 状態確認が終了した、現在の状態では発行操作を実行できなかった、または取り消しやプレビュー終了で処理を終了した |

出力項目は上記の固定分類と時刻に限ります。子プロセスの標準エラー、応答本文、コード、アカウント情報、トークン、識別子は出力しません。`local-auth-not-visible` は、その読み取りで認証を確認できなかったことを示します。この結果から保存の成否や原因は判定できません。過去の試行の復元には使えません。

## 検証

```powershell
node --test apps/codex-auth-preview/provider-auth-policy.test.mjs apps/codex-auth-preview/providers.test.mjs apps/codex-auth-preview/server.test.mjs
```

偽の子プロセスと Node.js の HTTP パーサーで、ブラウザー用の入口から認証状態の遷移を検証します。ループバック TCP が許可された環境では、`HUB_CODEX_AUTH_TEST_TCP=1` を設定して同じテストを実ソケット経由で実行できます。実 Codex のログインと Tailscale 越しのスマホ試験は公開担当と所有者が行います。
