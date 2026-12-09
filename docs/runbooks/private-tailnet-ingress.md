# LLM-01 の非公開 Hub 入口の有効化条件

現在の HTTP Serve 入口は閲覧専用です。localhost 編集、Tailnet IPv4 の GET/HEAD 閲覧、Cloudflare と現行プレビューの経路は維持します。

## 先に検証する登録専用の tsnet 入口

別途承認した `tsnet` 受け入れプロセスで、初回所有者のパスキー登録だけを扱う構成を先に検証します。既存の入口は引き継ぎません。`tsnet` は既存デーモンのノード ID や証明書を流用せず、専用ノードとして登録します。ノードの登録、到達を許す端末の範囲、固定 HTTPS 名とその証明書は事前に承認を得ます。自動登録、WFP の変更、CA の新設・配布は行いません。[tsnet Server API](https://tailscale.com/docs/reference/tsnet-server-api)

`tsnet` 側が TLS を終端し、実際に受け入れた接続を起点に `WhoIs` でピアを特定します。許可済みのノードと所有者のユーザー ID・ログイン名が権威ある応答と完全に一致した場合だけ通します。応答の欠落や不一致は拒否します。Hub はループバックだけで待ち受け、認証済みの専用プロトコルでこのプロセスから登録要求と検証済みのピア情報を受け取ります。転送された IP、`Host`、識別ヘッダーを本人性の根拠にしません。登録の秘密やピア情報の共有は照合に必要な範囲に絞り、登録の秘密はログに残しません。

Serve の raw TCP 転送からループバック TLS に渡す方式では、元の接続の来歴を証明できないため採用しません。HTTPS Serve の識別ヘッダー単独による認可も対象外です。この入口では Runner を登録しません。Runner の登録と認証は既存の専用経路に残し、mTLS と対象の照合を維持します。

Headscale を使う場合は、対象ホストと稼働版で固定名の DNS 設定が使えるか、承認済みの証明書でブラウザーがその HTTPS 名を信頼できるかを個別に確認します。[Headscale の開発版 DNS 文書](https://headscale.net/development/ref/dns/)

以上は設計候補です。対象ホスト・版での接続と本人性の照合、DNS・証明書、実機ブラウザーでの登録は未検証です。`tsnet` を同梱する場合は BSD-3-Clause の通知と固定バージョンの依存ライセンスを反映します。[Tailscale のライセンス](https://github.com/tailscale/tailscale/blob/main/LICENSE)

### 実機受入

1. ネイティブインストーラーで初回所有者の明示同意を確認し、登録の秘密は単回使用とし、再利用と期限切れを拒否することを確かめます。
2. ローカルからの Hub への直接要求と Tailnet 外からの登録要求が拒否されることを確認します。実機ブラウザーでは固定 HTTPS オリジンの一致と WebAuthn のユーザー検証（UV）を必須とし、不一致や UV 欠落を拒否します。
3. 既存経路で登録済みの Runner の同じプロファイルで、ベンダー一社の公式ログインと再照会を行い、別途承認した定型タスクの実行結果を同じ Runner から Hub が受領するところまで確認します。

従来の Inno インストーラーのボリュームルート検証は別経路の記録です。このチェックリストの合格範囲は検証した構成と操作に限ります。

## 旧来の Windows 直接 IPv4 経路

この経路を選ぶ場合は WFP による到着インターフェイスの強制と、以下の証拠が引き続き必要です。条件を満たすまでは `node server.mjs --start-private-tailnet` がリスナー作成前に終了します。登録専用の `tsnet` 入口は WFP に依存しません。

### 読み取り専用の事前確認

```powershell
node server.mjs --check-private-tailnet $TailnetIPv4 $CertDomain
```

対象ノードの IPv4 が Windows に割り当てられ、既存デーモンが稼働し、その IPv4 と `.ts.net` の証明書名を報告することを確認します。インストール済み CLI の `whois --json ip:port` の対応も確認します。接続の受け入れ、証明書の読み込み・発行、設定変更は行いません。

### 起動を許可するために必要な証拠

1. 管理者が別途承認した Windows Filtering Platform（WFP）の実装で、`FWPM_LAYER_ALE_AUTH_RECV_ACCEPT_V4` の TCP、専用の宛先 IPv4 とポートを対象にします。`FWPM_CONDITION_IP_ARRIVAL_INTERFACE` で現在の Tailscale アダプターの LUID を照合し、それ以外の到着インターフェイスとループバック経由の新規接続を遮断します。WFP の再認可では到着インターフェイスが空になる場合があるため、その扱いも負の試験に含めます。起動時に有効なフィルターと LUID を照合し、リスナー稼働中に保護が失われた場合は接続を閉じる仕組みが必要です。[WFP のフィルター条件](https://learn.microsoft.com/en-us/windows/win32/fwp/filtering-conditions-available-at-each-filtering-layer)・[再認可時の動作](https://learn.microsoft.com/en-us/windows/win32/fwp/ale-re-authorization)
2. 別途承認した隔離プローブで、同一の宛先 IPv4 とポートに対する Tailnet からの接続成功と、物理 LAN、ループバック、別 VPN からの TCP 拒否を記録します。WFP の分類記録を照合し、アダプター再作成またはポリシー喪失後に待ち受けを継続できないことを確認します。Node.js のアドレス指定は宛先を限定します。Winsock の `IP_IFLIST` はデータグラム受信、`IP_UNICAST_IF` は送信に適用されます。[Winsock の IPv4 ソケットオプション](https://learn.microsoft.com/en-us/windows/win32/winsock/ipproto-ip-socket-options)
3. 選択した IPv4 だけに HTTPS をバインドし、正確な `.ts.net` 名に有効な承認済み証明書と対応する秘密鍵を配備します。ユーザー環境で信頼される証明書チェーンを確認します。専用の HTTPS 入口は既存 Hub と同じプロセスの登録済み Runner ブリッジを使用し、同じ認可と停止処理に参加させます。登録済み Runner の mTLS、承認期限、対象の一致を保持します。運用前に所有者の許可と、別ユーザー・不明ユーザー・ヘッダー偽装の拒否を実接続で確認します。

Hub の認証処理は Windows の管理者保護パイプを指定して既存 Tailscale CLI を呼び、受け入れ済み TLS ソケットの `remoteAddress:remotePort` を `WhoIs` に渡します。応答のノードアドレスとタグを検査し、管理操作は設定した所有者のログイン名とユーザー ID の両方が完全に一致する場合に限ります。ユーザー ID は対象の Tailnet で管理者が確認した十進文字列を使います。クライアントの認証・転送ヘッダーは本人性の根拠になりません。保護パイプに接続できることは到着インターフェイスの証明とは別です。[Tailscale の保護パイプ](https://pkg.go.dev/tailscale.com/paths#WindowsProtectedPipePrefix)・[WhoIs の CLI 実装](https://github.com/tailscale/tailscale/blob/main/cmd/tailscale/cli/whois.go)

現行の直接 IPv4 経路はインストール済み CLI を呼び出すため、Hub への依存追加や再配布はありません。
