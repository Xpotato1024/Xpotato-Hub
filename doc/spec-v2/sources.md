# 一次資料と互換性gate

確認基準日: 2026-10-08。公開ドキュメントの対応機能と、このユーザーの実アカウント/実機で通った機能は別。URLの内容更新やversion変更では該当gateを再実施する。

| ID | 一次資料 | この設計で参照する点 |
|---|---|---|
| S01 | [Cloudflare Access JWT検証](https://developers.cloudflare.com/cloudflare-one/access-controls/applications/http-apps/authorization-cookie/validating-json/) | origin側でも署名とaudience等を検証する |
| S02 | [OpenAI Secure MCP Tunnel](https://developers.openai.com/api/docs/guides/secure-mcp-tunnels) | private MCP経路、organization/workspace/Tunnel権限の前提 |
| S03 | [OpenAI MCP Events](https://developers.openai.com/plugins/build/mcp-events) | 対応利用面、protocol、購読、webhook、署名、同一認証endpoint |
| S04 | [OpenAI plugin認証](https://developers.openai.com/plugins/build/auth) | OAuthと既存IdPの利用。実metadata/redirect/PKCEの受入 |
| S05 | [公式MCP Go SDK](https://github.com/modelcontextprotocol/go-sdk) | SDKとprotocolの対応表。独自手書きdispatcherを本番transportにしない |
| S06 | [Go release policy](https://go.dev/doc/devel/release#policy) | サポート中の修正済みtoolchainを選び固定する |
| S07 | [SQLite WAL](https://sqlite.org/wal.html) / [Go driver](https://pkg.go.dev/modernc.org/sqlite) | ローカル原本、単一writer、実組込み版/対象OSを確認 |
| S08 | [SQLite Backup API](https://sqlite.org/backup.html) | 一貫したsnapshotと復元の扱い |
| S09 | [Hermes API server](https://hermes-agent.nousresearch.com/docs/user-guide/features/api-server/) / [MCP client](https://hermes-agent.nousresearch.com/docs/user-guide/features/mcp/) | MCP利用とrun管理を別能力として扱い、実機版で再送/観測/停止を検証 |
| S10 | [Cloudflare replicas](https://developers.cloudflare.com/cloudflare-one/networks/connectors/cloudflare-tunnel/configure-tunnels/tunnel-availability/deploy-replicas/) | connector複数化は独立DBの同期ではない |
| S11 | [Terraform sensitive data](https://developer.hashicorp.com/terraform/language/manage-sensitive-data) | state/planの秘密をGitと分離する |
| S12 | [Cloudflare Terraform](https://developers.cloudflare.com/cloudflare-one/networks/connectors/cloudflare-tunnel/deployment-guides/terraform/) | Cloudflare構成を既存IaCへ統合する |
| S13 | [DADSレイアウト](https://design.digital.go.jp/dads/foundations/layout/accessibility/) / [見出し](https://design.digital.go.jp/dads/components/heading/usage/) | 可変幅、表示順/読み順、意味のある階層。PR #1の固定資産を継承 |

## G0: 接続ごとの実証

| 組合せ | 文書上の設計対象 | 実環境状態 |
|---|---|---|
| ChatGPT Webの対象Chat/Work画面 | MCP read/propose/request | Not Run。画面/plan/workspaceを記録してreadとwriteを個別確認 |
| ChatGPT iOS | 同じtoolを利用できる場合のみ | Not Run。Webで成功したことをiOSの成功としない |
| Dots＋Events | 認証済み購読→通知→Hub再確認 | Not Run。実購読/署名/失効/再取得を一つのsynthetic taskで検証 |
| Hermes MCP | HTTP/必要時stdioのtools | Not Run。実protocol、認証、tool schema適合を記録 |
| Hermes run API | submit/observe/requestStop | Not Run。版、永続化、再送保持期間、stop終端、隔離を検証 |
| Secure MCP Tunnel | private接続 | Not Run。organization/workspace権限、OAuth、Events outboundを別々に確認 |
| Cloudflare Web | 本人Access/Tunnel/origin JWT | Not Run。未認証/直接origin/他audience/失効/CSRFを拒否 |

G0報告はcommit/version、実protocol、対象画面、capabilityごとのunknown/documented/verified/unsupported、検証日時、匿名化証拠、失敗理由を持つ。secretや個人taskは含めない。未受入能力は既定disabled。G0の外部管理作業待ちでも、G1のoffline実装は進める。

## 資料を過信しないための条件

SDKがprotocolをサポートすることと、OpenAI固有Eventsを必要な認証/HTTP条件で扱えることは同じでない。Eventsは独立した適合試験を持つ。Hermesのidempotent submitは使用版の保持期間・再起動後の保証まで確認できた時だけ有効にする。停止要求の受付を終端と扱わない。

Go/SQLiteのパッチ版やCloudflareの実IDはこの文書に推測固定しない。実装時に依存lockと互換性報告へ固定し、リリース前のセキュリティ修正確認を行う。本PRは外部環境の設定変更を実施した証拠ではない。
