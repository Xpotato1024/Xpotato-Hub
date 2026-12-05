# ADR-003: 既存UIの読みやすさと空間利用

> 文書管理番号 ADR-0103

日付: 2026-10-08。対象: PR #1の表示層、baseline `1c4d72babbad2e6139da0c19f5410f6f4424e015`。旧仕様を維持する実装判断であり、新backendや運用経路の仕様を追加しません。

## 課題と採用判断

共通検索と一覧検索、画面の利用説明、実行項目ごとの定型注釈が重なり、初期表示で次の行動が遅く現れていました。共通ヘッダをナビ・編集/閲覧専用・再読込に整理し、「全タスク・検索」を検索の入口にします。画面名はh1と現在のナビで示します。

一覧は次の行動を先頭に置き、PCでは行動・プロジェクト・担当/状態/期限の列を揃えます。mobileでは行動と残件、担当/状態/期限/確認日時、プロジェクトを縦方向に読みます。省略記号や行数制限は使わず、長文と改行のない文字列も折り返します。本文16px・補足14pxを維持し、文字縮小による密度改善を行いません。

タスク詳細は次の行動、担当と期限・更新入口、根拠と条件を先に置きます。参照ID、URL文字列、lease、履歴、静的な表示説明は用途が分かるnative detailsへ集約します。期限種類、古さ、未確認、通信失敗、readonly、許可範囲・根拠、承認待ち/接続待ち、回復警告は必要な位置に残します。未登録の実行項目はdetails内の通常一覧にし、実行の巨大カードを生成しません。カンバンは900px以下で単一の縦方向へ並べます。

native dialogを保持し、両dialogにTab/Shift+Tab循環とEsc後のfocus復帰を適用します。実行dialogの動的入力にも既存DADS inputスタイルを適用し、主要操作領域を44px以上にします。確認・run・認可・通信・保存payloadの契約は変更しません。

## 根拠と代替

[DADSのレイアウト](https://design.digital.go.jp/dads/foundations/layout/)の一貫したグリッドと可変幅、[アクセシビリティ](https://design.digital.go.jp/dads/foundations/layout/accessibility/)のreflow、[見出しの使い方](https://design.digital.go.jp/dads/components/heading/usage/)の文書構造を参照しました（2026-10-08確認）。公式button/inputの埋込CSS、帰属とlicenseはbyteを保持します。DADS全面準拠やWCAG認証は主張しません。

全面table化はmobileの横スクロールを増やすため採用しません。カード追加・新ブランド・framework導入・本文の極小化・長文の切捨て・状態からの自動完了は、課題または今回の境界に合わないため採用しません。detailsは警告を隠すために使わず、操作判断に不要な常設説明と参照情報へ限定します。

## 検証と制約

[可読性QAと実測比較](../history/ui-readability.md)にfixture、selector、比較値、再現手順、新backendへ引き継ぐ表示上の条件を記録します。測定は同一の架空データと日時で実施し、探索時間や視線追跡の改善を主張しません。

稼働中Hub、原本・履歴・backup・processes、4317/4319、Main-01/NAS/Server/Cloudflare、ACL/firewall/サービス、実MCP/通知/資格情報は対象外です。実機iOS、screen reader、他Tailscale端末、実経路HTTPは未検証です。GitHubとGitの最終確認は親が行います。

## 無停止配備の互換性

新HTMLと旧JSの混在で起動例外が起きないよう、旧共通検索のform/input IDを非表示で保持する。新JSも旧HTMLに検索がある場合だけhandlerを登録する。架空HTTPで新旧HTML/JS/CSSの全8組合せを検証し、静的資産だけを個別の原子的置換で配備する。バックエンドのプロセスは再起動しない。
