# ADR-006: 公開・認証・構成・データ・秘密を分離する

状態: Accepted（設計方針）、公開/サービス登録は別承認。日付: 2026-10-08。

## 背景

サーバーは既存IaCで管理している。Main-01等へアプリ側判断で常駐サービスを置かず、当面LLM-01/Windows 11で進める必要がある。ホスト移行でログイン設定やtask履歴を再作成してはならない。

## 決定

GitHubはsource/release/schema、既存IaCはDNS/Access/Tunnel/host設定、外部IdPはidentity、DBは業務上のgrant/承認、外部secret管理はcredentialを所有する。ブラウザは将来hub.xpotato.net＋Cloudflare Access/Tunnel、AIは認証付きprivate MCPを基本にする。Tailscale/loopbackのみでowner認証しない。Cloudflare署名JWTをoriginでも検証し、本人HTTPとMCPを分離する。

## 代替

Tailscale限定は現行維持・初期試験には有用だが、クライアント非導入の本人Web利用に制限がある。MCPを初めから一般公開する案は不要な攻撃面を作るため見送る。全権限をCloudflareだけへ移す案は動的なtask承認を表現できない。秘密をGitやDB backupへ一括格納する案は移植性と漏洩時の分離に反する。

## 帰結

Cloudflare/Tunnelが利用できるかは実アカウントgateを持つ。公開DNSや別hostサービスをこのADRから作らない。clean Windows/Linux復元で分離を実証する。[認証/認可](../spec-v2/security.md)、[運用](../spec-v2/operations.md)。
