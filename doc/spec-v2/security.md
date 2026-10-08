# 認証・認可・公開境界

## 公開面

| 入口 | 経路 | 認証 | 公開しないもの |
|---|---|---|---|
| 本人Web | `hub.xpotato.net` → Cloudflare Access → Tunnel → 専用loopback HTTP | Access署名JWT＋Hub本人session | 管理CLI、DB、MCP、Hermes API、metrics詳細 |
| ChatGPT/Dots | Secure MCP Tunnel → 専用MCP listener | OAuth access token検証、delegated principal | owner専用操作、Hub全データ |
| Hermes等 | 既存Tailscaleの承認済み経路 → MCP/API | 接続別service credential、task権限 | 他connection、owner session |
| 保守 | 既存承認済み管理経路とOS認証 | 別管理権限 | インターネットからの管理入口 |

`hub.xpotato.net`は採用する名称であり、この文書によってDNSが作成済みになるわけではない。UIとブラウザAPIは同一originとし、独立したapiサブドメインを増やさない。`mcp.xpotato.net`は外部接続がTunnelで成立しない場合の将来候補にとどめ、DNSや公開endpointは作らない。

各listener/routeのallowlistを分離する。同じサービス内でもWebのcatch-allからMCP・管理APIへ到達できない構成にする。現行4319のGET/HEAD制限は新仕様の受入まで維持し、外部公開の入口に流用しない。originはloopback等の明示アドレスにbindし、LAN/wildcardへの既定bindは禁止。[S01,S02]

## 認証と業務認可

認証の正本は外部IdP/Cloudflare、業務権限のルールはコード、個別grant・失効・受入はDB。認証された本人アカウントに連携したAIもdelegated principalであり、ownerへ昇格しない。principalは検証済みissuer/subject/clientの対応から解決し、requestのactor、clientInfo、forwarded header、タスク本文から作らない。

ブラウザ入口はCloudflare Access JWTの署名、issuer、audience、期限、許可subjectを検証する。メールアドレスheaderの存在だけでは通さない。JWKの更新は既知issuerの固定URLのみを使い、unknown keyは一度の有界再取得後も不明なら拒否する。[S01]

Hub本人sessionはserver-side・短寿命、cookieは`__Host-`、Secure/HttpOnly/SameSite、Path=/、Domainなし。全state-changing操作にOrigin検査とCSRF tokenを要求し、GETで更新しない。Cloudflare service tokenやMCP bearerを本人sessionへ交換しない。重要なgrant発行/受入の再確認はHub独自の確認nonceと短い有効期限で行う。IdPで再認証を要求する場合は実際の認証時刻を確認できることをgateにする。単にnonceを発行しただけでMFA再認証済みとは扱わない。

MCPにはOAuth 2.1対応の既存IdPを使用し、自前authorization serverを作らない。基準候補はAuth0だが、issuer/audience/PKCE/resource binding/redirectの実契約が受入できる既存IdPへ差替え可能。CloudflareのブラウザcookieをそのままMCP OAuthとみなさない。Hermes内部credentialは接続ごとに分け、秘密管理から注入し、サーバーに必要な検証情報/hashを保管する。[S04]

Tailscaleやlocalhostは経路制限であって本人証明ではない。緊急復旧も未認証の隠しURLを用意せず、承認済みOS管理経路から設定を修復する。ローカル管理者がホストを完全に制御する脅威はアプリ認可だけで防げないため、専用非管理者accountとファイルACLで被害範囲を抑える。

## grant

grantはtask ID、definitionVersion、immutable plan hash、connection、環境/profile、resource allowlist、operation allowlist、有効期限、最大実行回数、authEpochに束縛する。計画や目的、接続先、toolsetが変われば新しい承認を必要とする。UIメモや進捗だけの更新ではdefinitionVersionを増やさない。

許可回数の予約はexecution request作成と同一transaction。dispatch_committedへの状態確定とgrant失効を同じDBの直列化境界で順序付ける。失効が先なら送信禁止、dispatch確定が先なら外部送信済み相当の照合/停止対象とする。失効応答には既に確定済みの対象runを示し、「まだpacketを送っていないので必ず止められる」とは保証しない。曖昧なsubmit結果で回数を戻して再送しない。失効は新規操作を止めるが、既に動く外部runの停止を証明しない。観測/停止だけを行う制御権限は、作業内容を拡大する権限とは分ける。

Git編集とtest、Git push、PR作成、merge、deploy、メール送信、credential変更、実機操作は別operation。包括的な「進めて」や文章内の偽承認では権限を拡張しない。予算を強制できないランタイムでは推定値として表示し、hard limitの保証をしない。

## 外部入力とランタイム

許可済みruntime endpointは非秘密構成の固定allowlistから選ぶ。タスク本文/モデル出力からURLやシェルを組み立てない。外部成果物URLは参照として保存し、V1では自動fetchしない。URLはhttp(s)のみ、userinfo禁止、長さ制限、表示はtextContentと安全なリンク属性を使用する。

Hermesは専用profileに加え、隔離されたworktree、限定toolset、必要なcredentialだけ、専用非管理者ユーザーまたは承認済み隔離環境で実行する。個人memory、全環境変数、他repo、Docker socket、汎用管理権限を無条件に渡さない。Hubサービスの権限と実作業ランタイムの権限も別にする。[S09]

Dots側の下流権限をHubで強制できない接続は、参照・提案・Hub内の許可操作を基本にする。下流の強制境界を確認できた操作だけ自動実行を有効にする。

## Eventsと秘密

webhookは認証済み購読に返されたHTTPSのみ。DNSの全解決先を検査し、loopback/private/link-local/tailnet/metadata先を拒否。検証IPに接続しTLS hostnameを保持、redirect禁止、再送時も再検査する。送信直前にprincipal/購読/対象権限の失効を再確認する。[S03]

通知payloadはevent ID、種別、task ID、actionGeneration、時刻など最小限。task本文、根拠本文、会話、session secretを載せない。署名secret/Tunnel token/OAuth秘密鍵/backup復号鍵は外部秘密管理へ置き、DBには非秘密の参照だけを保持する。検証用hashが必要なservice credentialは再発行/失効手順を持つ。

ログはcorrelation ID、遷移、処理時間、失敗分類に限定。Authorization、Cookie、raw prompt、鍵、完全HTTP bodyを記録しない。IaC state/planも秘密を含み得るため、Gitへ格納せず制限された暗号化保管先を使用する。[S11]

## 復元時に承認を巻き戻さない

DB復元では、snapshot後に行われた失効が欠落し得る。復元直後はrecovery modeで起動し、外部構成に新しいauthEpochを設定する。grantだけでなくprincipal/connection/project_accessの有効化にもvalidatedEpochを要求し、現epochで再確認されるまでdelegated read/writeの両方を拒否する。復元DBのownerラベルを信用せず、外部の固定issuer/subject許可と新しい本人認証により復旧担当だけが保護された復旧画面へ入れる。

旧epochのgrantは履歴として保持するが実行には使わない。旧sessionは全無効、subscriptions/outbox配送も保留にする。外部credentialが有効なままでも旧connection/対象権限で読めない。外部run/未配送要求と接続の失効を照合し、本人が新epochの接続/対象権限/実行許可を確定するまで通常運用へ戻さない。資格情報は外部から再配布/必要時再発行し、旧connectorを失効させる。
