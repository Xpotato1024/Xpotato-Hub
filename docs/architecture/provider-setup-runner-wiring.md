# 登録済み Windows Runner のプロバイダー準備

[Draft #103](https://github.com/Xpotato1024/Xpotato-Hub/pull/103) の引き継ぎ。初回対象は Hub と同居する Windows x64 のユーザー単位 Runner。差し戻し連携の登録を再利用し、プロバイダー準備は既定で無効にする。

## 現行配布版の受入状況

- **配布と起動** `3d21263` の GitHub ホスト Windows で、テスト署名 MSIX の昇格起動と合成 `--data` の検証が通過した（run `48154968409`）。標準ユーザーでのインストールと削除は通過し、同ユーザーでの実起動は未確認（run `48154968600`）。Inno 版の起動時の登録設定検証ではネイティブ ACL の確認に失敗した（run `48154968477`）。通常の引数なし MSIX 起動は観測のみで、インストール準備処理は行わない。
- **CLI の準備** Codex・Google・Claude の CLI 検証は合成フィクスチャで通過した。配布パッケージからの実 CLI の自動インストールは未検証。

共通の受入条件は、アプリの通常起動、承認済み Runner の利用、実 CLI の導入または再利用の確認、その Runner で無害なジョブを実行して完了ステータスを確認すること。受入対象と同一の Runner で有効と確認できた既存の CLI ログインがあれば再利用する。新規ログインが必要な場合は、所有者が各社の公式手順で直接認証し、認証情報は Hub に渡さない。

### プロバイダー別の認証状況

- **Codex** デバイスフローは合成チャレンジまで確認した。実機 iPhone でのサインインは未検証で、Codex 固有の受入項目として扱う。
- **Google Antigravity** 既存セッションで一度 `42` を返したことを確認した。新規サインインは未検証。[公式 SSH 手順](https://antigravity.google/docs/install/?tab=cli)では、ブラウザーで発行された認可コードを所有者が公式 CLI に直接貼り付ける必要がある。スマートフォンでの承認だけでは認証は完了せず、Hub は認可コードを受け付けない。
- **Claude Code（実機未検証）** Claude Team の席は提供されたが実機での認証は未確認。[Anthropic の認証要件](https://code.claude.com/docs/en/legal-and-compliance#authentication-and-credential-use)に従い、所有者が公式 Claude Code で直接ログインする。Hub はアプリ内での Claude.ai ログインや認証情報の仲介を行わない。

## 現行実装と不足

| 境界 | 現行ソースで確認できる事実 | 次段で埋める差分 |
| --- | --- | --- |
| 登録と mTLS | Runner CLI は固定設定から CA・クライアント証明書・鍵を読み、招待は標準入力で受ける。Hub の SQLite は招待と TLS で提示された証明書の SHA-256 指紋を結び付けて `pending` を作り、管理側の指紋照合後に `active` にする。TLS 1.3 で Runner は設定済み CA で Hub を検証し、Hub は TLS で鍵の保有を確認してアプリ側で指紋・期限・登録状態を判定する。[`cli.mjs`](../../apps/local-runner/cli.mjs) · [`hub.mjs`](../../apps/local-runner/hub.mjs) · [`transport.mjs`](../../apps/local-runner/transport.mjs) · [`storage.mjs`](../../apps/local-runner/storage.mjs) | 登録状態の原本は既存のキュー DB とし、同じ起動設定で mTLS の `status` を照合する。登録応答は Windows の実行ユーザーやプロバイダーの承認を含まないため、端末側の照合を追加する。 |
| Windows の起動 | Hub の SEA ランチャーは明示設定時だけ差し戻し用 mTLS リスナーを `127.0.0.1` で起動する。Runner の SEA は固定の CLI を起動し、`watch` は前景で待機する。Inno Setup の対象はユーザー単位の Hub で、通常版はスタートメニューから起動する。[`loadLocalReviewOptions`](../../apps/local-hub/server.mjs) · [登録リスナー](../../apps/local-hub/registered-review-listener.mjs) · [Hub SEA](../../scripts/distribution/launcher.cjs) · [Runner SEA](../../scripts/distribution/runner/launcher.cjs) · [Hub インストーラー](../../scripts/distribution/windows/hub.iss) | 従来のプレビュー CLI はローカルの `--runner-context` を読み込む。登録済みプレビューには同一プロセス向けの起動関数がある。正規起動からそのアダプターを組み立てる配線、配布版への組み込み、自動起動は未実装。最初は所有者が明示起動し、停止時に子プロセスと待受まで終了させる。[`provider-setup-cli.mjs`](../../apps/codex-auth-preview/provider-setup-cli.mjs) |
| 所有者認可 | Hub 本体の編集は localhost の Host・接続元・操作別 Origin 条件で制限され、別の Tailnet IPv4 入口は GET/HEAD のみ。プレビューは正確な HTTPS `.ts.net` ホスト、Serve の所有者ヘッダー、Funnel 拒否、起動ごとの単回解除と短命 Cookie、同一 Origin の JSON POST を要求する。[`server.mjs`](../../apps/local-hub/server.mjs) · [閲覧専用入口](../../apps/local-hub/tailnet-view.mjs) · [プレビュー認可](../../apps/codex-auth-preview/server.mjs) | スマホ用には承認済みの専用 Serve 経路だけを使い、既存の閲覧入口は引き続き GET/HEAD に限る。Serve ヘッダーの信頼は管理下のローカルプロセス境界が前提。同居する未信頼ユーザーやプロセスが待受に到達できる構成では有効化しない。別途、現在のプロバイダー承認を照合する。 [Tailscale Serve の識別ヘッダー](https://tailscale.com/docs/features/tailscale-serve#identity-headers) |
| 導入と認証 | `plan → confirm → status` は版・取得元・サイズ・ダイジェストを提示し、端末内の検証済み CLI を再利用または配置する。`account` は別同意で公式手順を返す。セットアップ起動ではログイン子プロセスが無効で、`status` は直前結果の表示。アカウント照会の実装は別モジュールにある。[`provider-setup.mjs`](../../apps/codex-auth-preview/provider-setup.mjs) · [コーディネーター](../../apps/codex-auth-preview/provider-setup-coordinator.mjs) · [Runner ランタイム](../../apps/local-runner/provider-setup-runtime.mjs) · [公式 CLI 照会](../../apps/local-runner/provider-native-account-probes.mjs) | 登録済みプレビューでは同じ CLI の再照会と失効時の観測無効化を実装済み。配布版の起動配線、更新と削除が未接続。旧 Codex 試用画面の App Server ログインや任意 API 照会をセットアップから利用できないようにし、認証開始は別の本人操作として扱う。 |

## 接続する契約

1. **起動時に一つの登録へ固定する。** 配布元が固定した起動モジュールを Runner と同じ Windows ユーザーで実行する。正規 Runner の固定 CA・証明書で mTLS の `status` を取得し、Hub の登録 ID・指紋・`active` と照合する。以後は同居 Hub の登録原本を権限を絞った同期読取で参照し、証明書の有効期間と登録の現行性を再判定する。Windows の実行 SID はプロセストークンから取得し、端末・プロファイル ID、ユーザー単位の導入方式、正規化したユーザーデータルートを所有者の端末内設定と照合する。Codex の専用プロファイルと他 CLI のユーザープロファイルもここで固定する。環境変数の表示名や HTTP 入力を本人性に使わない。読取不能・状態不一致・パスの実体差し替えは閉じた状態に戻し、鍵更新後は再起動と再承認を要する。
2. **許可を操作と版に束縛する。** 所有者が端末側の信頼済み経路で登録する承認を原本とし、付与者、失効状態、期限、Runner・端末 ID、証明書指紋、実行 SID、プロファイル、導入方式、データルート、プロバイダー、版、ダイジェスト、操作を記録する。`provider-setup` と `provider-account-consent` は別々に判定する。登録、差し戻し承認、ブラウザーセッション、画面の同意のどれかだけでは実行できない。承認済み実行ファイルは端末で絶対パス・由来・実体・版を検証し、確認済みの未導入だけを `null` とする。要求は固定操作と列挙済みプロバイダーに限定し、パス・URL・引数・環境の指定やジョブからの発火を受け付けない。
3. **導入とログインの証拠を分ける。** スマホで対象・配布元・版・サイズ・ダイジェストを確認し、一度限りの同意後に Runner で公式配布物のサイズ・ハッシュとカタログに指定がある署名を検証し、同一ボリュームで原子的に配置する。完了は端末の再検証で確認する。認証が必要なら別同意後に公式手順を表示し、本人が対象 Runner の公式 CLI で開始する。Codex のスマホ入力はその CLI が発行したチャレンジに対する OpenAI 公式ページで行う。案内表示・公式ページの完了・直前結果の再表示で認証成功に遷移させず、専用の再確認で同一の CLI と実行環境を照会する。スマホには対象 ID、版、導入状態、照会時刻と認証状態だけを返す。
4. **失効と更新を端末操作に結び付ける。** 起動、計画、同意消費、取得、公開直前、照会・結果返却で登録と承認を再判定する。取り消しと公開の順序を確定し、失効が先なら一時ファイルを片付けて公開を止める。既に配置済みのファイルは残り得るため、スマホには失効・停止確認待ちを区別して表示し、過去の認証済み表示を無効にする。セッション終了時も進行中の操作を閉じる。削除は新規受付停止・実行終了確認の後、所有を確認した管理版と専用起動設定だけを対象とする。更新では新しい固定版に再承認を取り、中断時は検証済みの現行版を保持する。前版への復帰も有効な承認を要する。公式クライアントのログアウトと Runner 登録の失効はそれぞれ別の操作とする。

本人が同じ Windows ユーザー・同じプロファイルで公式 CLI にログイン済みなら、資格を公式クライアントに保持したまま状態だけを再確認できる。状態照会が示すのは認証方式と利用可否で、アカウント所有者や資格の由来までは証明しない。本人の操作と承認済みのプロファイル管理が前提であり、他人の認証キャッシュ・トークン・API キーの借用や他のユーザー領域からのコピーは対象外。認証状態による API への自動切替やジョブ解禁も行わない。

## プロバイダーの対応段階

| 対象と固定版 | 次段の対応 | 検証状況 |
| --- | --- | --- |
| Codex `0.172.0` | 先行候補。承認済みの専用プロファイルで公式 `codex login --device-auth` を本人が開始し、許可済みアカウントでスマホの公式ページから完了する。`codex login status` が ChatGPT 認証を示した場合だけ確認済み。 [OpenAI 公式認証手順](https://learn.chatgpt.com/docs/auth#login-on-headless-devices) | 固定版カタログ・照会 fixture あり。この配線での実機導入、スマホ完結、取り消しは未検証。デバイスコードが許可されない環境では対象端末の公式手順へ案内する。 |
| Gemini（Google Antigravity CLI）`1.5.25` | 端末での公式ログインとスマホでの状態確認が候補。本人が `agy acp --login` を使い、公式フローが要求する入力はそのフローで行う。`agy usage --json` のクォータ応答を正規に確認できた場合だけ確認済み。 [Google 公式 ACP 手順](https://antigravity.google/docs/cli/acp/) | 固定版カタログ・照会 fixture あり。この配線の実機確認は未実施。スマホだけのログイン完結と Gemini CLI の別経路は対象外。 |
| Claude Code `2.1.332` | 端末上の公式ネイティブ CLI で本人が `claude auth login` を行い、許可された購読と第一者認証を `claude auth status` で確認する候補。Hub 内ログイン・購読資格の仲介は対象外。製品経由の導入・実行は適用条件を確認するまで有効化しない。 [CLI リファレンス](https://code.claude.com/docs/en/cli-reference) · [Anthropic の利用条件](https://code.claude.com/docs/en/legal-and-compliance#authentication-and-credential-use) | 固定版カタログ・照会 fixture あり。実購読での確認、管理導入、スマホからのログインは未検証。 |

固定版の根拠は [配布カタログ](../../apps/local-runner/provider-release-catalog.mjs)。Windows x64 ユーザー単位以外、別ホストの Runner、公開入口、API 認証、任意コマンドは本案の対象外。

## 受入マトリクス

最初は架空登録・鍵・CLI 出力を使う隔離 fixture で検証する。実機行には別途承認した Windows テストユーザーとスマホを使う。記録は対象リビジョン、非機密の対象 ID・版・時刻、状態、取得・起動回数に限る。実機でのプロバイダー導入・認証は未実施。登録 DB と管理 CLI の Windows fixture は末尾に記録する。

| ID | 手順 | 合格条件 | この版の足場 |
| --- | --- | --- | --- |
| R1 | 正規起動で招待→`join`→指紋照合→`approve`→mTLS `status`。未承認、別証明書・CA、期限切れ、別 SID・プロファイル・データルートで繰り返す。 | 一致する `active` と現行の完全な承認がある時だけ待受と計画が有効。各負例の取得・CLI 起動は 0。 | 登録済みプレビューの合成 Runner・mTLS 結合試験あり。配布版の起動配線は未実装。 [登録試験](../../apps/local-runner/pilot.test.mjs) · [コーディネーター試験](../../apps/codex-auth-preview/provider-setup-coordinator.test.mjs) |
| R2 | スマホで専用 Serve を開き、所有者で `plan`。別ユーザー、セッションなし・期限切れ、別 Origin、同意の再送・別プロバイダーを fixture で確認する。既存 Tailnet IPv4 入口には更新を試す。 | 所有者の一致する初回同意だけ進む。他の要求は拒否され、既存入口は閲覧専用。 | ループバックと所有者セッションの fixture あり。実 Serve・スマホは未検証。 |
| R3 | 未導入の承認済み版を選び、スマホで拒否→再計画→確認→状態確認。同版の再確認、壊れた配布物、取得中断、許可外の配布先、並行確認を試す。 | 拒否と失敗は公開 0。正規の初回だけ取得・配置 1 回、同版再利用で追加取得 0。スマホの導入状態が実体と一致する。 | 模擬取得と再利用は fixture あり。 [ランタイム試験](../../apps/local-runner/provider-setup-runtime.test.mjs) · [取得試験](../../apps/local-runner/provider-release-fetch.test.mjs) |
| R4 | 同一ユーザー・プロファイルの認証済み、未認証、API 方式、応答異常と、別プロファイルを模擬する。別承認を付与して公式手順を表示し、認証前後に再確認する。 | 正規応答だけが確認済み。未認証・不明・拒否を区別し、別プロファイルは起動 0。手順表示だけでは成功せず、再照会結果だけを表示。 | 固定 CLI 照会の単体試験と、登録済みプレビューから通常設定までの Codex 合成ステータス試験あり。 [照会試験](../../apps/local-runner/provider-native-account-probes.test.mjs) |
| R5 | 承認済み実機で Codex の公式デバイスコードを本人が開始し、スマホで完了→Runner 側で再確認。Gemini と Claude は許可された端末手順を各々完了→スマホで状態確認。中断・期限切れも確認する。 | 対象 Runner の照会でのみ認証済みに遷移する。中断・期限切れは未確認。Hub を経由する資格情報や CLI 生出力は 0。 | 実機未検証。Claude は適用条件確認後に実施。 |
| R6 | 計画後・公開直前・照会中・切断中それぞれで、別々に承認取消し・登録失効・セッション終了を行い、再接続・再送する。 | 新規受付を拒否。公開前は配置 0。既存表示は無効。停止未確認は未確認のまま表示し、新たな承認なしに再開しない。 | 取得中取消しと結果破棄の fixture あり。合成登録・承認の失効後に通常設定で結果を隠すことと、プレビュー停止時の照会中止を確認。実機の一連の操作は未検証。 |
| R7 | 管理版 A から B へ更新する。途中で中断し、復旧後に B を再承認。許可済み A へ復帰し、最後に停止して管理版を削除、再起動する。 | 中断で A を保持。成功時だけ検証済み B へ切替。削除後は対象の管理版・待受・子プロセスがなく、外部導入 CLI、公式認証ストア、他ユーザーのデータを保持する。 | 更新・復帰・削除の統合は未実装。Hub インストーラーの削除試験では代替できない。 |

## 通常の所有者設定で導入完了と表示する条件

**実装済み。** 登録済みプレビューの所有者セッションで `recheck` を行うと、対象にひも付く導入・認証状態がメモリ内に記録され、再照会の応答には状態だけを返す。起動側が登録済みプレビューから返された `providerStateTarget` を `providerStateTargets` に含め、`readProviderObservations` とともに同じプロセスの `createServer` に渡すと、通常の localhost `GET /management` が一致する対象の状態を HTML に表示する。ページの取得にプレビューの解除キー・Cookie は不要で、通常 Hub に再照会用の API は追加していない。表示時に CLI の照会は起動しない。GET ごとに対象単位で所有者設定と現行の登録を 1 回非同期で照合し、3 プロバイダーの観測をまとめて読み取る。登録と実行環境を確認したうえで、導入と認証照会の承認および観測期限をプロバイダーごとに確認する。読み取り結果は次の GET に持ち越さない。登録対象を照合できなければ保存済みの観測も破棄する。未観測の対象、導入承認の失効、登録解除では両欄が「未確認」になり、認証照会の承認だけを取り消した場合は導入状態を維持して公式ログイン欄を「未確認」にする。反映は次の GET からで、表示済みページの自動更新はない。[通常設定のルート](../../apps/local-hub/server.mjs) · [登録済みプレビューの起動](../../apps/codex-auth-preview/provider-registered-launch.mjs) · [観測の照合](../../apps/local-runner/provider-observations.mjs)

**結合試験。** 同じテストプロセスで、合成証明書で登録・承認した Runner、ループバックの登録済みプレビュー、通常の `createServer` を使う。Windows の所有者設定と ACL の合成スナップショットを起動時に検証し、Codex の模擬ステータスを再照会する。対象別の HTML、承認・登録失効や証明書指紋差し替え直後の HTML、表示時の CLI 起動なしを確認する。照会直前に所有者設定の選択先が変われば起動せず、照会中に変われば結果を破棄する。ローカル TCP 接続が拒否される環境では、実際にループバックで待ち受けた両 HTTP サーバーにメモリ内ソケットで要求する。ディスク試験は `HUB_PILOT_TEST_ROOT` がある場合に限り、実 SQLite・承認ファイルで起動、再照会 1 回、観測読取、登録失効後の読取を確認する。Windows のディスク読み取りは、登録 DB の検査や承認ディレクトリ・ファイルの前後確認ごとに、再解析ポイントを検査する PowerShell 子プロセスを起動する。繰り返しのシナリオはメモリ内で実行し、実運用向けの照合は省略しない。[結合試験とディスク試験](../../apps/codex-auth-preview/provider-registered-launch.test.mjs) · [パス検査](../../apps/local-runner/workspace-paths.mjs)

**Windows 起動用の登録照合。** `assembleWindowsProviderRegistration` は、起動側が独立に固定したアプリケーションルートと所有者 SID で所有者設定を検証する。選択された Runner・端末・プロファイルが起動側の登録対象と一致し、同じキューに固定した Runner ID と証明書指紋で有効な登録がある場合だけ reader を返す。reader は呼び出しごとに所有者設定を読み直した後、証明書と登録の期限、現行の登録状態、キューの同一性を検証する。この照合で得られるのは登録対象までで、プロバイダー操作の承認は別の原本で判定する。[Windows 起動用の登録照合](../../apps/local-runner/provider-windows-registration.mjs)

**登録済みプレビューの起動。** 明示起動の `startRegisteredProviderPreview` で、独立に固定したアプリケーションルート・所有者 SID・登録対象を使い、所有者設定とキューの照合を組み立てる。所有者 SID は Runner の実行 SID と一致させ、プロセストークンも別に照合する。起動時の mTLS `status` と、同じキュー・証明書を使う現行登録の確認を両方要求する。再照会の受付、CLI 照会の直前、結果の取込と返却、通常設定での表示前に所有者設定と登録を読み直す。`provider-setup` と `provider-account-consent` の現行承認は、独立して検証した保護ディレクトリの承認原本で操作ごとに判定する。[登録済みプレビューの起動](../../apps/codex-auth-preview/provider-registered-launch.mjs) · [登録・実行環境・承認の契約](../../apps/local-runner/provider-registered-context.mjs)

### 通常の Windows 起動で確認する前提

通常版 Inno Setup はユーザー単位で Hub を配置し、`init --data` で台帳がない場合だけ初期化する。スタートメニューのショートカットは `{localappdata}\Xpotato\hub\xpotato-hub.exe` に `{localappdata}\Xpotato\data\hub\tasks.json` とポート `4317` を渡す。インストーラーは所有者設定、Runner 登録、プロバイダー承認を作成しない。[Hub インストーラー](../../scripts/distribution/windows/hub.iss)

SEA は展開前の実行ファイルパスと実体を解決した台帳パスを `loadLocalReviewOptions` に渡す。そこで固定の Windows PowerShell から継承トークンの SID と Windows が解決した `LocalApplicationData` を取得し、両パスが通常版の配置と一致する場合だけ、固定の `provider-owner-binding.json` を既存の保護付き reader で読む。SID、固定ローカルボリューム、正規パス、再解析ポイント・ハードリンク、所有者と DACL、同じハンドルから読んだ JSON を検査する。成功時は localhost の `GET/HEAD /management` に `owner-binding=selector-validated` を返す。欠落、別 SID、別 Windows プロファイル、ACL やパスの不一致、読取失敗では `owner-binding=unverified`。ソース起動も同じ診断を返すが、配布 exe の配置を使わないため `unverified` となる。起動時の診断ヘッダーからは SID、パス、選択された ID を除く。[通常の Hub 起動](../../apps/local-hub/server.mjs) · [配布版 Hub の起動](../../scripts/distribution/launcher.cjs) · [所有者設定の読取](../../apps/local-runner/provider-owner-binding-windows.mjs)

通常版の localhost `GET /management` は、既存の登録レビュー連携を有効にした場合に、起動時に固定した保護付き選択を読み直す。同じキュー接続で有効な `active` 登録、設定済みの指紋、端末 ID、論理プロファイル ID が一致する場合に、その対象を表示する。指紋と対象が一致した登録の失効・期限切れは、次の GET で状態を明記し、控えめな色で表示する。この場合は CLI の導入・ログイン状態を表示しない。折りたたみと再表示は手動で、表示中のページにだけ反映し、登録や履歴は変更しない。登録の欠落・不一致・確認失敗は失効とみなさず、対象を表示しない。有効な対象の CLI 導入と公式ログインは引き続き「未確認」とする。診断ヘッダーの内容は起動時点のまま保持する。[通常起動の試験](../../test/provider-startup.test.mjs)

`selector-validated` が示すのは選択ファイルの保護と形式まで。差し戻し用の設定はキュー、Runner ID、証明書指紋、リポジトリ承認を持つ。登録原本の reader は固定の公開証明書と同じキューを使い、現行の `active` と期限を検証するが、端末 ID と実行プロファイルは別の信頼済み入力を必要とする。次に必要なのは、所有者が承認した単一の Runner・端末・論理プロファイルを、実行 SID とデータルート、同じ登録キューと Runner 側の固定 mTLS 設定へ結び付ける配備元。照会にはさらに承認原本の固定ディレクトリと付与者 ID、現行の `provider-setup` と `provider-account-consent`、承認版 CLI の検証が必要。差し戻しの承認はこの二つの承認に使わない。[登録 reader](../../apps/local-runner/provider-registration-reader.mjs) · [承認 reader](../../apps/local-runner/provider-setup-grants.mjs)

**この段階の受入。** [通常起動 fixture](../../test/provider-startup.test.mjs) は Inno のショートカット引数で SEA ランチャーを実行し、SEA 展開、ファイル、Windows の観測、ソケットを合成入力で置き換える。通常の `/management` で、正しい保護付きファイルだけが `selector-validated` になり、別 SID・別 Windows プロファイル・ファイルなし・継承を切っていない DACL・読取不能では `unverified` になることを確認する。全ケースで `provider-grants=unverified`、`observations=unavailable` とし、三社の CLI 照会とログイン開始は 0 回。論理プロファイル不一致や期限切れ・失効済みの登録と承認では、既存の登録済み照会で実行を拒否する。有効な照会で公式 CLI が未ログインを明示した場合にだけ「必要」とし、証拠不足の「未確認」と区別する。合成試験は実インストール、Windows ACL の実機読取、CLI による公式ログイン状態の再照会を証明しない。[登録済み照会の試験](../../apps/codex-auth-preview/provider-registered-launch.test.mjs) · [三社の照会試験](../../apps/local-runner/provider-native-account-probes.test.mjs)

| 確認対象 | 完了判定に使う証跡 |
| --- | --- |
| CLI の導入 | 対象リビジョン、Runner・端末・プロファイル ID、プロバイダー、固定版、照会時刻を記録する。現行の登録と承認を照合し、その実行ユーザーの領域で承認版の CLI の実体・サイズ・ダイジェストを再検証する。カタログに署名指定がある場合は署名も照合する。再検証が通った対象を導入済みとする。信頼できる確認で承認版の CLI がないと判定した対象は「利用可能な CLI なし」、観測の欠落・重複・不一致・期限切れ・失効・読取失敗は「未確認」とする。 |
| 公式ログインの要否 | 別途承認された同一 CLI・同一実行環境の照会で、公式アカウントが確認済みなら「不要」、公式ログインが必要だと判定できれば「必要」とする。照会失敗や判定不能は「未確認」とし、導入の証跡が有効なら導入状態は表示する。共有する記録には状態だけを残し、アカウント識別子、資格情報、確認コード、CLI 生出力は含めない。 |
| 通常設定からの受入 | 架空の登録・承認・照会結果を使い、通常の localhost 入口から設定を開く。有効な証跡がある対象の表示と、証跡のない別対象の「未確認」が同時に成立することを確認する。同じプロバイダーでも別対象の結果や失効済みの結果では確定しない。表示による CLI 起動・取得・ログイン開始は各 0 回とし、Tailnet 閲覧専用入口から結果に到達できないことを確認する。 |

三社の固定版導入試験では、隔離 fixture で一致する承認と検証済みバイト列の配置を各 1 回確認する。無承認、版・ダイジェストの不一致、配布物の破損、配置直前の承認失効では配置されないことを確認する。実機導入と同じ対象での公式アカウント認証は未確認。[三社の固定版導入試験](../../apps/codex-auth-preview/provider-install-acceptance.test.mjs) · [公式 CLI 照会の試験](../../apps/local-runner/provider-native-account-probes.test.mjs)

### 既存登録に Windows Runner の実行対象を結び付ける

**今回の差分で実装済み（基点 `e673178`）。** 同じ Windows x64 端末・ユーザーで動く単一の Runner を対象に、承認済みのローカル運用者が既存リスナーと同じキューへ端末 ID と論理プロファイル ID を登録する。

```text
node apps/local-runner/hub.mjs <absolute-queue.sqlite> bind-windows-provider-target <runner> <fingerprint> <endpoint-id> <profile-id>
```

- コマンドは既存キューの正規絶対パスと 4 つの識別値を受け取る。Runner exe、構成 JSON、ユーザーデータルートを指定する引数は設けない。書込み側は旧 DB に nullable な `runners.windows_provider_target` を追加し、同じトランザクションで完全一致の指紋、`active`、登録期限を確認する。列に保存するのはスキーマ版、指紋、端末 ID、プロファイル ID。同一の再実行は成功し、変更は拒否する。既存の登録・状態応答は維持する。[登録管理 CLI](../../apps/local-runner/hub.mjs) · [SQLite の登録と移行](../../apps/local-runner/storage.mjs)
- `createWindowsProviderTargetReader` は、呼出元が渡したキュー、Runner ID、指紋、端末 ID、プロファイル ID、公開クライアント証明書を照合する。読取ごとに同じ DB の現行行、有効期間、ファイル同一性を検査し、すべて一致すると `{ runnerId, endpointId, profileId, certificateFingerprint }` を内部へ返す。未移行・未登録・不一致・失効・読取不能では `null`。通常 Hub/SEA には未接続で、DB の登録はプロバイダー操作の承認を付与しない。[登録 reader](../../apps/local-runner/provider-registration-reader.mjs)

**独立検証（依頼時の報告）。** 基点 `e673178` の現行 DB/CLI 差分は実 Windows 上の架空 fixture で 12/12 合格。ディスク上の旧 SQLite を管理 CLI の別プロセスで移行・登録し、CLI 終了後の読取専用の再オープンで対象を確認した。試験は同じ行の再登録、余分な引数、別キュー・別 ID、証明書期限・指紋変更・失効、読取前後の DB バイト列と SQLite sidecar の不在も検査する。通常 SEA の配線と実アカウントの利用はこの検証の対象外。[登録 reader の試験](../../apps/local-runner/provider-registration-reader.test.mjs) · [所有者設定の試験](../../apps/local-runner/provider-owner-binding.test.mjs)

**通常 Hub/SEA の登録診断（基点 `ec41c87`）。** 通常版の配置で保護付き選択ファイルを読み、Runner ID が既存の登録レビュー設定に一致した場合に `POST /runner/v1/provider-registration-status` を既存のループバック mTLS リスナーで受け付ける。要求は空の JSON オブジェクト。Runner は固定した CA と既存の Runner 証明書で接続する。Hub は TLS で提示された証明書と設定済みの指紋を照合し、選択ファイルを再読取した後、リスナーが保持するキュー接続から同一 Runner の現行登録、期限、端末 ID と論理プロファイル ID を確認する。応答は `{"registered":true}` または `{"registered":false}`。証明書なし、別の指紋、未承認・期限切れ・失効済みの登録は拒否する。通常の `/management` は起動時の選択ファイル診断を表示する。Tailnet 入口は登録診断を転送しない。[通常 Hub の設定](../../apps/local-hub/server.mjs) · [既存リスナー](../../apps/local-hub/registered-review-listener.mjs) · [起動の回帰試験](../../test/provider-startup.test.mjs)

キューの選定・保護は既存の登録レビュー運用の前提。診断はキューを開き直さず、選択ファイルのパスや DB のパスを要求から受け取らない。直接の SQLite 読取では、ACL を採取する既存の PowerShell がハンドルを閉じた後、SQLite が同じパスを開く。その間のパスの同一性と接続終了までのジャーナルの保護を保証するには追加の実装が必要になる。既存の接続上の照会で診断を完結させることで、追加の SQLite 接続、ネイティブ依存、待受を省ける。[Windows 読取の保証範囲](../../apps/local-runner/provider-grant-directory-reader.mjs)

## Windows 配布版の受入

[Windows installer](../../.github/workflows/windows-installer.yml) の `windows-2025` ジョブで、対象コミットの通常版 Hub と Runner SEA を使う。既存のインストーラー用 Hub ビルド、Node.js 26、ホスト済みイメージの Git for Windows と OpenSSL を再利用し、同じコミットから通常版 Runner をビルドする。試験の子プロセスには必要な環境変数だけを渡す。[CI 専用のセットアップ](../../scripts/distribution/windows/provider-registration-smoke.ps1)

| QA プロファイルの `LocalApplicationData` からの相対パス | 用意する配置 |
| --- | --- |
| `Xpotato\hub\xpotato-hub.exe` | 配布ビルドのコピー。`hub` ディレクトリは実行ユーザー所有とし、継承を切った DACL で実行ユーザーにフルコントロールを付与する。 |
| `Xpotato\hub\provider-owner-binding.json` | 架空の Runner・端末・プロファイルを指定する。所有者と DACL は `hub` と同じ条件とする。 |
| `Xpotato\data\hub\tasks.json` | タスクと履歴が空の合成台帳を置く。 |

セットアップは使い捨ての GitHub ホスト済み Windows ジョブを明示した場合に限って実行する。Windows が解決する既知フォルダーを使い、既存の Hub 配置、台帳ディレクトリ、再解析ポイントがあれば中止する。追加したファイルとディレクトリを個別に記録し、終了時に子プロセスを閉じてから片付ける。

試験は登録レビュー用の起動・証明書・SQLite の fixture を再利用する。同じ Hub バイナリを公式配置外から起動した場合は診断ルートが存在しない。公式配置では、承認済み Runner に端末・プロファイルを紐付ける前は `false`、紐付け直後は `true`、同じ Hub を起動したまま登録を失効すると Runner CLI が終了コード `1` で拒否を返す。待受と接続は `127.0.0.1` に限る。

既存の登録レビュー試験は GitHub API の応答を合成する。この登録診断の受入は配布版をそのまま使い、空の台帳とトークンなしの設定で GitHub に接続しない。選択ファイルのネイティブ検査、TLS、ディスク上の SQLite、Runner CLI は製品の実装を通る。[配布版の試験](../../scripts/distribution/registered-review.test.mjs)

ホスト済みイメージの既知フォルダーからドライブ直下までが製品の ACL 検査を通らない場合、公式配置の試験は失敗として記録する。既存の親階層の ACL は変更しない。その場合、同じ CI ステップで `-OutsideKnownFolderOnly` を付ければ公式配置外での拒否だけを再現できる。公式配置での登録の受入には、製品の所有者・ACL 条件を満たす固定ローカルボリュームの使い捨て Windows 環境が必要となる。

この受入で確認する範囲は Runner の登録照会と失効。Codex・Claude・Antigravity の実 CLI 導入・認証とモバイルからのログインは別の受入項目として扱う。通常オンボーディングには、配備元による実行 SID、データルート、Runner 実体・構成・CA の固定と、操作別の承認、導入・公式ログイン状態の観測を通常起動に接続する作業が残る。[登録と実行環境の契約](../../apps/local-runner/provider-registered-context.mjs)

### 配布 Runner の明示的な再照会

Windows x64 の Runner SEA は `provider-observe google-antigravity` と `provider-observe anthropic` を受け付ける。Windows 由来の所有者 SID とプロファイル、保護済みの選択・起動レコード、`provider-runner.json` の固定ループバック mTLS オリジンと TLS 参照から実行対象を決める。同一のキュー ID と現行の登録、プロバイダー版とダイジェストに対応する導入・認証照会の承認を照合する。保護ファイルの ACL と内容は同じハンドルから採取し、カタログで固定した実行ファイルの実体・格納場所・ダイジェストを検証する。既存の `observeRegisteredProvider` と Hub の観測チケットを使い、受領した状態を通常の管理画面に反映する。配備と試験の入口は [Runner の再照会手順](../../scripts/distribution/runner/README.md#登録済みプロバイダーの状態を再照会する) を参照。

### 登録済み Runner の独立した読取専用照合（実装前）

GitHub Actions run `48185535318` の最初の拒否箇所はボリュームルートだった。既存の Windows の選択ファイル検証と認可の拒否条件を維持する。[実行記録](https://github.com/Xpotato1024/Xpotato-Hub/actions/runs/48185535318)

既存のループバック mTLS で提示されたクライアント証明書の鍵保有を確認し、リスナーが保持するキューの現行登録と照合する読取専用診断を提案する。運用者が Runner とは独立した信頼済み経路で固定した Runner ID・端末 ID・論理プロファイル ID と証明書指紋を、既存の `bind-windows-provider-target` による紐付けに完全一致させる。Runner の自己申告は照合の根拠に使わない。失効・期限切れ・不一致・読取不能では確認を拒否する。プロバイダー操作には、実行主体の本人性と運用者による現行の操作別承認を引き続き独立に確認する。

受入では、通常の Windows 起動が既定で読取専用のまま、完全一致時だけ登録対象を確認できることを確かめる。不一致への変更や登録失効は次の照会で再判定し、確認を拒否する。実機での公式プロバイダーログインとスマートフォンでの操作は、それぞれ別の受入項目として検証する。
