# Xpotato-Hub

親のAGENTS.mdに従い、GitはWSL、commitと文書は日本語で作成します。
runtime/は個人データ・履歴・設定・ログの保存領域です。Gitに追加しません。
既存のlocalhost編集とTailscale IPv4の閲覧専用入口を維持します。
ネットワーク・ACL・firewall・service永続化・外部公開は、対象の明示承認後に行います。
回帰テストは架空fixtureを使用し、個人原本を書き換えません。

プロジェクト文書の入口は [docs/README.md](docs/README.md) です。[ADR の採番・状態・置換](docs/decisions/README.md)に従い、判断記録は同じ場所で管理します。コンポーネントの起動・検証の入口はソースと同じ場所の README に置きます。

## レビュー前の確認

- まず [機械検証の手順](docs/runbooks/review-checks.md) に従い、lint、共有契約の型、テスト全件、CSS の色と生成一致を確認します。結果はレビュー対象の版とともに記録します。
- 続いて、このファイルと対象範囲の文書に沿って、データ、権限、公開範囲などの前提を確認します。変更の意図、設計、画面上の情報優先度や操作性は人がレビューします。
