# ADR-0001 Hubの接続管理、認証、配信

- 日付：2026-12-05
- 状態：提案
- 適用範囲：Hubの接続管理、認証、配信の設計。初回は検証環境で本人1人、明示した1リポジトリのGitHub読み取りに限る。

## 現在の観測範囲

既存のPR・CI観測は本人1人が使うループバック環境に限る。CLIのPR #22はマージ済みで、ブラウザー側は別途レビュー中。

Cloudflare Access、環境のプロビジョニング、Web Push、GitHubへの書き込み、自律実行は提案段階で、既存の観測経路には未接続。

## 目的と最初の範囲

分岐図を主画面に保ち、設定を「接続先」「エージェント」「通知」に分離する。初回は検証環境で本人1人・選択した1リポジトリ・GitHub読み取り専用。既存ローカルHubの業務許可は置き換えず、GitHub Projects、実承認の実行・マージ・デプロイは別段階とする。App設置・対象追加・DNS切替はそれぞれ明示操作とし、このADRは設定変更を伴わない。

~~~text
人のPWA ── Cloudflare Access ── Hub Worker ── 設定・現在状態・履歴
GitHub ── 署名付きWebhook入口 ── 許可照合 ── イベント記録
Runner ── 外向きHTTPS＋個別機械認証 ── 作業取得・報告API
通知対象イベント ── 送信待ち台帳 ── Web Push ── 端末
                                     タップ ── 再認証 ── 受信箱
~~~

## 認証・登録・管理対象

- **人**：Cloudflare Accessを入口にする。WorkerでもJWTの署名、発行元、対象、期限を検証。Hub内でプロジェクト権限を再判定する。Access通過だけでは管理権もマージ権も持たない。
- **GitHub**：所有者が個人またはOrganizationでGitHub Appを選択リポジトリにインストール。Hubで管理対象をさらに明示選択する。許可は installation ID / repository ID / 許可時の owner ID に結びつける。改名で勝手に対象を変えず、移管・停止・解除では停止して再承認。別組織の同名リポジトリ、公開リポジトリ、App側で後から追加されたリポジトリへは暗黙に広げない。インストールトークンはサーバーだけが持ち、対象と権限を狭める。Webhook入口は人間のログインと分け、生のボディの署名、配信ID、管理対象を確認してから受理。重複や順不同で状態を巻き戻さない。
- **Runner**：実行場所（LLM-01、WS-01、クラウド）、Runner ID、Codex/Claude/Geminiの種類、各実行を別物として記録。管理者が対象プロジェクト、報告・受領などの能力、有効期限を選ぶ。招待は一回限り・短命とし、安全な入力で登録。以後は人のCookieや共有PATではなく、別対象の機械認証とRunner別・取消可能なHub権限で、外向きHTTPSだけを使う。対応能力がない／オフラインなら受領待ちのまま。任意の既存セッションを遠隔操作できるとは扱わない。フィードバックの待機・受領・反映は別状態。

## 人間のGUIとエージェントのCLI

| GUI設定 | 操作と表示 |
|---|---|
| 接続先 | 個人・Orgの所有者、選択リポジトリ、対象プロジェクト、読み取り確認。接続済／権限不足／照合停止と最終同期。 |
| エージェント | 実行場所、プロバイダー、担当、許可、最終応答。登録・再発行・失効。通常の稼働表示は分岐図に残す。 |
| 通知 | この端末の購読、テスト通知、停止、通知種別。通知がなくても受信箱を使える。 |

~~~text
hubctl enroll
hubctl capabilities --json
hubctl task claim --project hub --json
hubctl run report --run <run-id> --idempotency-key <id> --json
hubctl feedback ack <id> --json
~~~

CLIとMCPは同じ型・権限・状態遷移を共有する。連携の初期段階で実マージやデプロイのコマンドは設けない。将来は正確なPRの版に紐づく人の判断と独立した実行役を分ける。

## 配信と通知

本体は Worker + Static Assets からHTTPS配信。仮のドメイン候補は hub.xpotato.net。既存DNSや利用中のルートを別途照合する。APIと案件情報はネットワーク専用、no-store。初期のService Workerはpush/clickだけで案件をキャッシュしない。AccessがService Worker取得をログインへリダイレクトして更新を妨げる場合に限り、データを含まない固定アセットの完全一致GET/HEADだけを認証対象から分ける。未知パス、SPA fallback、Workerの別URLからAPIを迂回できないことを検証する。

iPhone/iPadはiOS/iPadOS 16.4以降でホーム画面に追加し、アプリ内でユーザーが通知を許可。App Store配布は不要。判断待ち・差し戻し・要対応の返信などを通知し、進捗の心拍は通知しない。状態変更と送信待ち記録を同時に確定し、イベントIDと端末のPush購読IDの組で重複を減らす。環境ごとのVAPID鍵で送信し、有効期限・再試行上限を設ける。送信受付と端末表示を区別し、厳密な一回配送は保証しない。ロック画面は「Hubに確認項目があります」まで。タップ後に同一オリジンの受信箱で再認証・権限確認し、通知から直接承認しない。

## 責務の境界と再構築

以下は目標の配置。検証済みデモを一括移設する指示ではない。

~~~text
apps/
  web/             # 人向けの概要・設定・PWA
  worker/          # ルート、認証、API、通知の入口
  cli/             # hubctl
packages/
  domain/          # 接続・権限・状態・イベント
  contracts/       # Web/CLI/Runner共通のスキーマ
  adapters/        # github / d1 / push / runners
migrations/
infra/
  iac/             # OpenTofuの構成。Cloudflare資源、Access、ルート、DNS
  wrangler/        # Workerのビルド、binding、配信
docs/
  adr/
  runbooks/
tests/
  contract/
  e2e/
~~~

local・staging・productionでHost、Worker、Accessのaudience、DB、GitHub App／インストール許可、Runner認証、VAPID鍵・購読を分離。OpenTofuで資源・権限・ルートを宣言し、WranglerでWorkerコード・静的アセット・bindingを配信する。同一資源を二重管理しない。秘密の値は環境の秘密管理に置き、GitやIaCの出力に載せない。環境を明記したdry-run、差分、再実行可能なbootstrap、失効・停止・ロールバック手順を備える。IdP接続、GitHub Appの同意、通知許可、本番DNS切替は人が行う。WorkerのVersion URLを独立した検証環境の代わりにしない。

### IaCエンジンの選択

新設するHubのIaCは **OpenTofuを第一候補**とする。Cloudflare公式の名称と手順は Terraform Provider だが、上流と同じ `cloudflare/cloudflare` はOpenTofu Registryにも掲載されている。Hubでは既存Terraform stateを引き継ぐ決定はなく、HashiCorp製CLIでなければならない要件は確認できていない。CloudflareのOpenTofu全面サポートや、対象設定の動作を確認済みという意味ではない。既存サイト等のstateがあっても、この選択だけでは移行しない。

OpenTofu本体とプロバイダーを固定し、ロックファイルに記録する。まず隔離環境で `tofu init -backend=false`、`tofu validate`、スキーマを確認。次に検証環境だけを対象に `tofu plan` をレビューして、Access・DNS・必要時のD1の範囲を検証する。本番の適用や既存stateの移行は別判断とする。同じstateを両CLIで運用しない。既存stateへの移行が必要になればバックアップと差分なしの計画を別途確認する。

[Cloudflare Provider公式](https://developers.cloudflare.com/api/terraform/) · [OpenTofu RegistryのCloudflare Provider](https://search.opentofu.org/provider/cloudflare/cloudflare/latest) · [OpenTofu移行ガイド](https://opentofu.org/docs/intro/migration/)

同一CloudflareアカウントのD1無料利用枠は別DBでも共有。Siteを巻き込まないことが要件なら、アカウント単位で分離するか当面Hub履歴を既存ローカル側に保つ。利用量を実測する前に共有枠へつながない。接続後も、行単位の予算、要求上限、枯渇時の停止をHub側に設ける。

## 段階と受入条件

1. 設定モックと共通契約。サービスの認証や権限を変更せず、ローカルで再現。
2. 検証環境で本人1人・明示した1リポジトリを読み取り。別Orgの同名、移管・解除、署名不正・重複・順不同で権限と結果が漏れない。
3. Runner 1台で進捗・返信の受領と反映を実証。期限切れ・別プロジェクト・能力不足は拒否。iPhone実機でホーム画面起動、通知許可、期限切れのAccessからの復帰、購読停止を確認。
4. 対象拡張、GitHub Projects、実承認・マージは別の判断。権限失効、通知停止、旧経路に戻る手順を先に検証。

## 一次資料

- [GitHub App導入](https://docs.github.com/en/apps/using-github-apps/installing-a-github-app-from-a-third-party) · [範囲を絞ったトークン](https://docs.github.com/en/apps/creating-github-apps/authenticating-with-a-github-app/generating-an-installation-access-token-for-a-github-app) · [Webhook署名](https://docs.github.com/en/webhooks/using-webhooks/validating-webhook-deliveries)
- [AccessのJWT検証](https://developers.cloudflare.com/cloudflare-one/access-controls/applications/http-apps/authorization-cookie/validating-json/) · [機械用Service Token](https://developers.cloudflare.com/cloudflare-one/access-controls/service-credentials/service-tokens/)
- [WorkerとStatic Assetsのルート](https://developers.cloudflare.com/workers/static-assets/routing/worker-script/) · [Wrangler環境](https://developers.cloudflare.com/workers/wrangler/environments/) · [D1利用枠のアカウント単位適用](https://developers.cloudflare.com/changelog/post/2026-09-01-d1-free-tier-limit-enforcement/)
- [iOS/iPadOSのWeb Push](https://webkit.org/blog/13878/web-push-for-web-apps-on-ios-and-ipados/) · [Service Workerの更新](https://www.w3.org/TR/service-workers/#update-algorithm) · [VAPID RFC](https://www.rfc-editor.org/rfc/rfc8292.html)
