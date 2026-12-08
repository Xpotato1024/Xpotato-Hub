# LLM-01 の非公開 Hub 入口の有効化条件

現在の HTTP Serve 入口は閲覧専用です。書き込みを扱う HTTPS 入口は、Windows が TCP の到着インターフェイスを強制できるまで起動を拒否します。`node server.mjs --start-private-tailnet` はリスナーの作成前に終了します。

## 読み取り専用の事前確認

```powershell
node server.mjs --check-private-tailnet $TailnetIPv4 $CertDomain
```

対象ノードの IPv4 が Windows に割り当てられ、既存デーモンが稼働し、その IPv4 と `.ts.net` の証明書名を報告することを確認します。インストール済み CLI の `whois --json ip:port` の対応も確認します。接続の受け入れ、証明書の読み込み・発行、設定変更は行いません。

## 起動を許可するために必要な証拠

1. 管理者が別途承認した Windows Filtering Platform（WFP）の実装で、`FWPM_LAYER_ALE_AUTH_RECV_ACCEPT_V4` の TCP、専用の宛先 IPv4 とポートを対象にします。`FWPM_CONDITION_IP_ARRIVAL_INTERFACE` で現在の Tailscale アダプターの LUID を照合し、それ以外の到着インターフェイスとループバック経由の新規接続を遮断します。WFP の再認可では到着インターフェイスが空になる場合があるため、その扱いも負の試験に含めます。起動時に有効なフィルターと LUID を照合し、リスナー稼働中に保護が失われた場合は接続を閉じる仕組みが必要です。[WFP のフィルター条件](https://learn.microsoft.com/en-us/windows/win32/fwp/filtering-conditions-available-at-each-filtering-layer)・[再認可時の動作](https://learn.microsoft.com/en-us/windows/win32/fwp/ale-re-authorization)
2. 別途承認した隔離プローブで、同一の宛先 IPv4 とポートに対する Tailnet からの接続成功と、物理 LAN、ループバック、別 VPN からの TCP 拒否を記録します。WFP の分類記録を照合し、アダプター再作成またはポリシー喪失後に待ち受けを継続できないことを確認します。Node.js のアドレス指定は宛先を限定します。Winsock の `IP_IFLIST` はデータグラム受信、`IP_UNICAST_IF` は送信に適用されます。[Winsock の IPv4 ソケットオプション](https://learn.microsoft.com/en-us/windows/win32/winsock/ipproto-ip-socket-options)
3. 選択した IPv4 だけに HTTPS をバインドし、正確な `.ts.net` 名に有効な承認済み証明書と対応する秘密鍵を配備します。ユーザー環境で信頼される証明書チェーンを確認します。専用の HTTPS 入口は既存 Hub と同じプロセスの登録済み Runner ブリッジを使用し、同じ認可と停止処理に参加させます。登録済み Runner の mTLS、承認期限、対象の一致を保持します。運用前に所有者の許可と、別ユーザー・不明ユーザー・ヘッダー偽装の拒否を実接続で確認します。

Hub の認証処理は Windows の管理者保護パイプを指定して既存 Tailscale CLI を呼び、受け入れ済み TLS ソケットの `remoteAddress:remotePort` を `WhoIs` に渡します。応答のノードアドレスとタグを検査し、管理操作は設定した所有者のログイン名とユーザー ID の両方が完全に一致する場合に限ります。ユーザー ID は対象の Tailnet で管理者が確認した十進文字列を使います。クライアントの認証・転送ヘッダーは本人性の根拠になりません。保護パイプに接続できることは到着インターフェイスの証明とは別です。[Tailscale の保護パイプ](https://pkg.go.dev/tailscale.com/paths#WindowsProtectedPipePrefix)・[WhoIs の CLI 実装](https://github.com/tailscale/tailscale/blob/main/cmd/tailscale/cli/whois.go)

WFP の実装と受け入れ試験が用意できない場合、Tailscale 内部で TCP を受け入れる `tsnet` を選べます。この場合は新しい Tailnet ノードの登録とそのアクセス範囲について承認が必要です。既存ノードの証明書を流用せず、新しい名前に対して事前に承認済みの証明書を使います。現行の変更はインストール済み CLI を呼び出すため、Hub への依存追加や再配布はありません。`tsnet` を組み込む場合は BSD-3-Clause の通知と固定バージョンの依存ライセンスを同梱物に反映します。[tsnet の公式手順](https://tailscale.com/docs/features/tsnet/how-to/create-basic-tsnet-app)・[Tailscale のライセンス](https://github.com/tailscale/tailscale/blob/main/LICENSE)
