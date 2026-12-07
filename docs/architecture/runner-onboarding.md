# Runner の初回準備とモバイル認証

状態は #103 の設計提案です。モバイル Auth UI は未実装で、実端末からの認証・再認証は未検証です。[実装順と受入条件](../roadmap.md#runner-の初回準備とモバイル認証) · [Runner の登録契約](runner-enrollment.md)

## 初回だけ行う準備

1. 管理者の承認を得て、Runner を対象 Windows ユーザーの領域に導入し、端末登録、作業プロファイル、所有者限定のプライベート HTTPS 入口を設定します。既存の localhost 編集と Tailscale IPv4 の閲覧専用プレビューを維持します。この準備を済ませた端末では、以後の Codex の初回認証と再認証をスマホで完結できる設計とします。RustDesk、デスクトップへのアクセス、ホスト側のブラウザー操作は不要とします。
2. Runner は承認済みの絶対パスにある公式 Codex CLI と、対象プロファイルの認証状態を確認します。対応 CLI が導入済みなら導入を省き、有効な認証があればログインも省きます。CLI が未導入なら、承認済みの公式配布経路と固定バージョンが確認できた場合だけ、ユーザー領域に導入します。管理者権限・グローバル PATH の変更は不要とし、非対応版や確認不能な配布物では作業を保留します。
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

| 対象 | 設計方針 |
| --- | --- |
| ローカル Runner の Codex | 上記の App Server 経路を使います。Codex のホスト型デプロイメントは独立した経路とし、その公式の認証・権限要件を個別に確認します。Runner の認証状態や資格情報は引き渡しません。 |
| Claude | Hub に Claude の OAuth ログインを組み込まず、購読資格・セッショントークンの取得や仲介も行いません。Hub 連携には利用者自身のキーによる公式対応 API を使います。ネイティブの Claude 利用は、本人が Hub の外で独立した公式フローを使います。[Anthropic の Legal and compliance](https://code.claude.com/docs/en/legal-and-compliance#authentication-and-credential-use) |
| Gemini | 上流 CLI の `NO_BROWSER` は手動認証経路です。Hub 連携としての動作は未検証で、CLI の OAuth 情報は取得・転用しません。Hub 連携の候補は Gemini API または Vertex AI の公式認証です。[上流の手動認証](https://github.com/google-gemini/gemini-cli/blob/main/packages/core/src/code_assist/oauth2.ts) · [公式の認証方式](https://geminicli.com/docs/get-started/authentication/) · [OAuth の利用境界](https://geminicli.com/docs/faq/) |

API キーを使う場合は、利用者が管理する実行環境の保管先で対象アダプターにだけ供給します。Hub の認証画面、台帳、モバイル経路でキーを預かりません。
