# ADR-005: Go単一サービスとローカルSQLiteを採用する

状態: Accepted（設計方針）、次期実装待ち。日付: 2026-10-08。旧v0.1のNode/TypeScript/Fastify選定を置き換える。

## 背景

当面Windows 11で稼働し、将来Linuxへ簡単に移したい。複数接続の更新、再送受付、通知待ちの整合が必要だが、DB専用サービスや分散基盤を増やす規模ではない。

## 決定

Go、net/http、公式MCP Go SDK、database/sql、modernc.org/sqliteを基準にする。依存版と実SQLite版は導入gateで修正済み版へ固定。SQLite WALの単一writerと短いtransactionで状態/receipt/event/outboxを同時commitする。外部通信をtransaction外へ出す。UI資産は言語変更から独立して継承する。

## 代替

Node/TypeScriptは既存再利用では有利だが、長期のOS非依存サービス配布を優先。PostgreSQLは高可用性/複数host writerが必要になるまで不採用。JSON原本継続は履歴全量書換と複数操作の原子性管理が複雑になる。CGO driverはOS別build運用の必要が確認された時に再評価。

## 帰結

Go移植のコストは発生するが、現行Node版を止めず別実装で受入する。単一実行ファイルでもDB/構成/secretを埋め込まない。[技術選定](../spec-v2/architecture.md)、[保存契約](../spec-v2/domain-and-api.md)を参照。
