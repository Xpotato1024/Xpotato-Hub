# Runner の初回準備とモバイル認証

状態は #103 の設計提案です。独立した試用画面で認証経路を確認します。本番の Runner 連携と、実端末からの認証・再認証は受入試験の対象です。[実装順と受入条件](../roadmap.md#runner-の初回準備とモバイル認証) · [Runner の登録契約](runner-enrollment.md)

## 初回だけ行う準備

1. 管理者の承認を得て、Runner を対象 Windows ユーザーの領域に導入し、端末登録、作業プロファイル、所有者限定のプライベート HTTPS 入口を設定します。既存の localhost 編集と Tailscale IPv4 の閲覧専用プレビューを維持します。この準備を済ませた端末では、以後の Codex の初回認証と再認証をスマホで完結できる設計とします。RustDesk、デスクトップへのアクセス、ホスト側のブラウザー操作は不要とします。
2. Codex と Claude Code は、承認済みの絶対パスにある対応版の公式 CLI を先に使います。Codex は対象プロファイルの有効な認証も再利用します。CLI がない場合の任意導入は、公式配布経路、固定バージョン、利用者の承認を扱う別設計です。試用画面に導入操作はありません。
3. 固定編集では既存の専用 `CODEX_HOME` を維持し、そこで有効な既存認証をそのまま使います。一般用ホームの指示が固定編集に混入しないことを証明できるまで、一般用ホームへの切替を保留します。認証ストアのコピーやプロファイル・端末・利用者間の認証共有は行いません。

## Codex のデバイスコード

LLM-01 に実際に導入された Codex App Server のスキーマに `chatgptDeviceCode` があります。これはスキーマ上の対応を示します。モバイルでの利用可否は受入試験で確認します。対象の CLI 版と生成スキーマを実装時の互換性確認に使います。[OpenAI の Codex App Server 仕様](https://learn.chatgpt.com/docs/app-server)

1. 所有者はローカルまたはプライベートの認証画面（Auth UI）で、対象 Runner の端末とプロファイルを明示的に選び、認証または再認証を開始します。Runner は対象プロファイルの App Server にローカルで接続し、`account/read` で状態を確認します。初回認証または再認証が必要なときだけ、本人の操作を受けて `account/login/start` を `chatgptDeviceCode` で呼びます。
2. Auth UI は App Server が返した URL が公式確認ページ（`https://auth.openai.com/codex/device`）であることを確認し、選択した端末、公式ページへのリンク、短時間で失効する一回限りのコードを表示します。本人がスマホのブラウザーで OpenAI 公式ページを開き、そこでコードを使います。Hub に認証情報を入力する欄は設けません。
3. 認証試行を所有者・端末・プロファイルと内部の `loginId` に紐付けます。現在の試行に対応する `account/login/completed` の成功通知と対象プロファイルの `account/read` を照合してから認証状態を更新します。取消し・期限切れでは表示と待機を終了し、保留中の試行は `account/login/cancel` で取り消します。失敗・切断・再起動からは認証状態を再確認し、失効した試行や遅延通知で実行を解禁しません。再試行は本人の明示操作から新しい試行を始めます。

### 認証の境界

- スマホからの Auth UI は所有者限定のプライベート HTTPS 入口で提供します。サーバー側で画面・API と各状態変更操作の権限、対象端末、オリジンを確認します。閲覧専用プレビューからは画面、状態取得、開始・取消し API のいずれにも到達させません。App Server 自体はホスト内に留めます。
- コードと試行の照合情報は有効期間中だけ保持し、レスポンスをキャッシュさせません。コードは URL、ブラウザーストレージ、ログ、テレメトリー、DB、実行台帳に残しません。応答本文や生のエラーを記録せず、必要な状態だけを扱います。
- Codex が認証情報の保存と更新を担当し、Runner 側の専用認証ストアに留めます。Hub・スマホ・MCP・閲覧プレビューにはパスワード、セッション、アクセス／更新トークン、認証ファイルを転送しません。実行には、認証済みであることに加えて通常の対象版・作業範囲・割当・実行承認が必要です。

## プロバイダーごとの経路

アカウント経路のあるプロバイダーは `account` を既定にします。試用画面ではモードを先に確定して、選んだ方式の確認だけを実行します。アカウントの認証状態を確認できない場合も選択を維持します。API キーの有無による自動切替や、従量課金経路への自動移行は行いません。

| 対象 | 既定の方式 | 試用画面での対応 |
| --- | --- | --- |
| ローカル Runner の Codex | `account/codex` | App Server の公式デバイスコード経路で ChatGPT 認証を確認します。明示選択の `api/openai-api` は方針だけを定義し、キー入力や認証ルートは未実装です。ホスト型デプロイメントの認証・権限は個別に確認します。 |
| Gemini | `account/google-antigravity` | 本人が公式 `agy` でログインし、所有者の操作で試用画面からクォータ照会を行えます。明示選択の `api/gemini-api` は、公式 API のモデル一覧でキーを確認します。[Google Antigravity の認証](https://antigravity.google/docs/install/) · [Gemini API のモデル一覧](https://aistudio.google.com/api-reference/models/list-models) |
| Claude | `account/anthropic` | 本人が Hub の外で公式 Claude Code の認証フローを使います。Hub は Claude の OAuth を組み込まず、アカウント資格情報を取得・中継しません。明示選択の `api/anthropic-api` は、公式 API のモデル一覧でキーを確認します。[Anthropic の認証・資格情報の利用条件](https://code.claude.com/docs/en/legal-and-compliance#authentication-and-credential-use) · [Claude API のモデル一覧](https://platform.claude.com/docs/en/api/models/list) |
| DeepSeek | `api/deepseek-api` | API を既定にできる方針だけを定義しています。試用画面に操作や API 通信の実装はありません。[DeepSeek API の認証](https://api-docs.deepseek.com/api/deepseek-api/) |

Gemini の個人向けアカウント経路は Antigravity を使います。所有者が明示的に確認した場合だけ、試用画面はホストで固定した実行ファイルを SHA-512 で検証し、非対話の `agy usage --json` を呼びます。公式 v1.5.25 の未ログイン環境では、ログインを開始せずに拒否されることを確認済みです。Google の公式仕様では、この照会は Gemini API キー認証で利用できません。終了コードが 0 でエラー出力がなく、JSON 1 件にクォータ照会の結果、有効なクォータ枠、モデルのターン数とトークン数がともに 0 であることを確認できた場合だけ、Google アカウントを確認済みと表示します。クォータの形式が一致しない応答は未確認として扱い、クォータ値と CLI の生出力は返しません。この状態は認証確認の表示にだけ使います。[個人向け Gemini CLI の提供終了](https://developers.google.com/gemini-code-assist/docs/deprecations/code-assist-individuals) · [Antigravity CLI のクォータ照会](https://antigravity.google/docs/cli/commands/usage/)

アカウントの認証情報は公式のクライアントが管理します。Hub は認証ストアを読み取らず、認証ファイルやトークンを移しません。API キーの確認には、利用者が実行環境で対象アダプター向けに設定したキーを、その方式を選んだリクエストでだけ供給します。Hub の認証画面、台帳、モバイル経路でキーを預かりません。

### LLM-01 の Gemini アカウント実行

LLM-01 では、監督下の試行で公式 Windows 版 Antigravity CLI v1.5.25 の SHA-512 を照合しました。空の作業ディレクトリと空のプロファイル用ディレクトリを使い、API キーを渡さずに、公式 CLI が OS 内の既存のアカウント認証を利用できました。固定の合成加算を 1 回実行し、ストリームは `SUCCESS`、1 ターン、応答 `42` を返しました。ツールイベントと標準エラー出力は観測されませんでした。承認済みの Runner 証明書でループバック mTLS 経由の割当と結果受領を行い、SQLite の再オープン後に `42` が残り、Runner の送信待ちが空であることを確認しました。

本番の実行経路は保留です。固定呼び出しと設定で、全ツール、フック、外部アクセスが実行前に遮断されることを対象版で確認する必要があります。ヘッドレス実行は権限拒否後も終了コード 0 を返す場合があり、CLI はグローバルやプラグインのフックを読み込めます。クォータ照会は認証状態の表示専用で、実行には別途 Runner への承認が必要です。[ヘッドレス実行の権限](https://antigravity.google/docs/cli/headless/#permissions-in-headless-mode) · [CLI のフック読み込み](https://antigravity.google/docs/hooks/#managing-hooks-in-antigravity-cli)

プロトコル試験では既存の合成加算プロファイルを使い、起動箇所で固定のヘッドレス JSON 応答を返します。登録承認、開始前の結果拒否、mTLS 経由の結果送信、受領応答が失われたときの再送を検証します。登録済みの一時領域を `HUB_PILOT_TEST_ROOT` に渡すと、Hub と Runner の SQLite を開き直しても同じ受領応答が返り、再実行しないことを検証します。

監督下の Windows 受入試験を行う場合は、本人が公式 CLI でアカウント認証を済ませ、OpenSSL と登録済みの一時領域を用意します。リポジトリのルートで、公式 Windows v1.5.25 の `agy.exe` の正規絶対パスと、信頼済みの公式リリース SHA-512 を設定します。通常の CI ではスキップされます。

```powershell
$env:HUB_PILOT_TEST_ROOT = '<登録済みの TempRoot>'
$env:HUB_AGY_1_5_25_EXE = '<公式 agy.exe の正規絶対パス>'
$env:HUB_AGY_1_5_25_SHA512 = '<公式リリースの SHA-512>'
$env:HUB_AGY_LIVE_ACCEPTANCE = '1'
try {
  node --test --test-name-pattern='^Antigravity supervised Windows account smoke' apps/local-runner/pilot.test.mjs
} finally {
  Remove-Item Env:HUB_AGY_LIVE_ACCEPTANCE
}
```

試験は登録領域の専用サブディレクトリに実行ファイルだけを複製し、起動するバイト列の SHA-512 を照合します。固定プロンプトを 1 回だけ送り、標準エラー出力、ツールイベント、想定外の応答を失敗として扱います。終了時に試験が作ったサブディレクトリを削除します。登録領域自体は登録した担当者が終了確認します。
