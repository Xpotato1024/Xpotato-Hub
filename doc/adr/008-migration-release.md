# ADR-008: UIを先行し、次期backendは一方向に段階移行する

状態: Accepted（設計方針）、次期切替は未承認。日付: 2026-10-08。

## 背景

現行Hubによる作業管理を止めず、DADSの読みやすさを改善したい。新backend、公開、認証、DBまで同時に変えると障害原因と責任が曖昧になる。

## 決定

PR #1は旧backend/API/schema/原本/実行processを維持したUI改善と回帰。PR #2は次期仕様とADRの文書化。次期Go実装とインフラ適用は後続の別変更にする。旧JSONは全量snapshotと意味比較でSQLiteへ一方向importし、二つの書込正本を作らない。

移行/復元はread-only/dispatch-disabledで開始する。外部のauthEpochを更新して古いbackup内grantを再使用せず、復元connection/project_accessも再確認までread/writeを拒否する。旧session/購読配送を無効にし、外部run/outboxを照合する。旧新版の独立DBを同じTunnelに同時接続しない。

## 代替

全面同時置換はサービス継続と検証容易性に反する。JSON/SQLite双方向同期は不要な競合解決を増やす。更新済み新DBを捨てて旧JSONへ戻す案はデータ損失になる。

## 帰結

UIのtokens/DOM/fixtureはGoへ引継ぐ。計画切替では短い更新停止を許容するが、今回のUI改善で現在の業務processは停止しない。[UI ADR](003-readable-ui.md)、[移行手順](../spec-v2/operations.md)、[段階計画](../spec-v2/acceptance.md)。
