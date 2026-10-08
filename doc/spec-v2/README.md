# 次期Xpotato-Hub仕様 v0.2

決定日: 2026-10-08。状態: 設計方針合意済み／新バックエンド・認証・公開・移行は未実装、実環境受入前。

この文書群が次期仕様の正本である。旧v0.1設計パックのNode.js/TypeScript/Fastify/better-sqlite3、Linux常駐先行の記述を置き換える。リポジトリ直下READMEと既存運用文書は、現在稼働する旧Node.js版の手順として存続する。新仕様の文書をマージしても現行アプリ・原本・ネットワーク設定は切り替わらない。

## 固定する方針

| 対象 | 決定 |
|---|---|
| 当面のホスト | LLM-01 / Windows 11。Main-01、NAS-01等への配備は今回対象外 |
| アプリ | Goの単一サービス。HTTP/MCP入口、業務処理、保存、外部アダプターを内部で分離 |
| データ | ローカルSQLite WAL。単一原本、短い書込トランザクション、整合バックアップ |
| UI | PR #1で改善したDADS部分採用のHTML/CSS/vanilla JSを継承。装飾目的の全面改修をしない |
| ブラウザ | 将来の`hub.xpotato.net`＋Cloudflare Access/Tunnel。現在のTailscale閲覧専用入口を勝手に公開へ転用しない |
| AI | ChatGPT/Dots/Hermes等が共通MCP契約を利用。通知先と制御可能ランタイムを区別 |
| 責任境界 | GitHub=ソース/成果物、既存IaC=構成、外部IdP=認証、Hub DB=業務上の承認、秘密管理=credential |
| 実装順 | 契約/保存→対話MCP→Hermes限定実行→Dots通知→移行受入。新サービスの本番適用は別のIaC承認 |

Go採用は性能改善の主張ではなく、Windows/Linuxで配備できる小さい常駐サービスと責務整理を優先した判断である。UIの表示契約と試験はバックエンドの言語から独立させる。

## 読む順序

1. [要件と範囲](requirements.md)
2. [構成と技術選定](architecture.md)
3. [認証・認可・公開](security.md)
4. [データと実行契約](domain-and-api.md)
5. [配備・移行・復元](operations.md)
6. [受入試験・実装計画](acceptance.md)
7. [一次資料と互換性gate](sources.md)

ADR: [004 責務と範囲](../adr/004-collaboration-scope.md)、[005 Go/SQLite](../adr/005-go-sqlite.md)、[006 公開と移植性](../adr/006-access-portability.md)、[007 実行の安全性](../adr/007-execution-safety.md)、[008 段階移行](../adr/008-migration-release.md)。UIの判断は[003 読みやすさ](../adr/003-readable-ui.md)を継承する。

## 完了状態の表現

文書のリンク・要件/試験対応の検査と、Go実装のテスト、実アカウントの接続受入は別である。本PRにはGoサービス、DB migration実行、Cloudflare/Tunnel/IdP設定、実credential、実subscriptions、実ジョブ起動を含めない。未実施のアプリ受入ケースは全件Not Runとして扱う。

依存の修正済みパッチ版、実issuer/audience、Cloudflare application ID、Tunnel/workspace、バックアップ送信先、Windowsサービスaccountは導入gateで実値を確認する。推測値を設定して公開しない。これらは決定済み設計の環境パラメータであり、最初のoffline実装を止める理由ではない。

## 文書検査とレビュー

リポジトリrootで `node doc/spec-v2/validate.mjs .` を実行し、リンク・要件・受入ID・一次資料参照・UTF-8とsource hashを検査します。結果はvalidation.jsonへ保存します。これはアプリや実接続の受入ではありません。

独立レビューで復元時の閲覧権限復活とdispatch/失効競合を修正し、対象を固定した再レビューで両件の解消を確認しました。実装・実接続試験は未実施です。
