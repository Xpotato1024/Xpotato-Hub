# DADS採用記録 / ADR-001

> 文書管理番号 ADR-0101

2026-10-07、軽量な既存HTMLアプリへデジタル庁デザインシステムの一部を適用しました。政府サイトのidentityやロゴは使用せず、Xpotato-Hubの個人用UIとして設計します。

## 採用元と固定

- [DADS β v2.18.0](https://design.digital.go.jp/dads/) の基本デザイン・コンポーネント仕様を参照。
- [公式HTMLサンプル](https://github.com/digital-go-jp/design-system-example-components-html/tree/af8b6656c8d864a22ef444d088e5568f3416f6aa)、commit af8b6656c8d864a22ef444d088e5568f3416f6aa（2026-09-09）を固定。
- button.css / input-text.cssをpublic/style.cssの先頭に埋め込み、ローカルのtokenとlayoutで組み合わせています。React/Storybook/公式package一式は導入していません。
- MIT licenseと帰属はthird_party/dads/LICENSE、source hashはthird_party/dads/SOURCE.jsonに保存。自動追従やCDN依存なし。

## 採用範囲

[カラー](https://design.digital.go.jp/dads/foundations/color/)のtext 4.5:1・操作境界3:1を確認し、focusは黒4px＋Yellow-300の二重表示を採用しました。状態には必ず日本語の文字ラベルがあり、色だけで区別しません。

[タイポグラフィ](https://design.digital.go.jp/dads/foundations/typography/)を参考に、本文16px、主要task16px、補足14px、metadata12px、行高1.7を基本とします。Noto Sans JPを先頭に置き、ローカルの日本語system fontへfallbackします。外部fontは取得しません。

[ボタン](https://design.digital.go.jp/dads/components/button/)の塗り/outline/textの役割、md48pxとsm36pxを導入し、smの実操作高は44pxへ増やしました。検索・フォームは常時見えるlabelを持ち、必須表示・条件のsupport text・具体的なerrorを保持します。[入力欄の仕様](https://design.digital.go.jp/dads/components/input-text/usage/)

余白は4/8/12/16/24/32pxを主に使い、入力・panelは8px、sm buttonは6px、statusは4pxのradiusです。巨大カードを増やさず、desktopは列を揃えた一覧、mobileは同じ情報を見出し付きの縦並びにします。期限と詳細条件はnative detailsで展開できます。skip link、native button/select/checkbox、aria-expandedとdialogを保持します。

## 独自調整と非準拠箇所

- 主色はXpotato-Hubの紫#5b2c91、hover#451d70、active#30134fです。政府のブランド色・identityの再現ではありません。
- システムfont fallback、独自のlist/grid・nav・summary・status・responsive breakpointを使用します。正式DADSテーブルcomponentへ全面置換せず、mobileで横に広いtableを作りません。
- disabledは説明を伴う閲覧専用として表示し、公式の淡い色から#595959/#eeeeeeへ調整して可読性を保ちます。
- HTMLサンプルのbutton/inputを組み合わせた部分採用です。DADS全面準拠やWCAG認証を主張しません。全component・全支援技術・全ブラウザーの検証は未実施です。
- network/API/schema、原本r39・44件・履歴38件、read-only制限は変更しません。calendarやhome-deviceの機能追加は別の設計対象です。

実測QAはruntime/qa/design-qa.jsonとdesktop/mobile screenshotに保存します。個人タスクの写る画像はGitに追加しません。

## 実測結果

独立した一時profileのBrave/Chromiumで、1280・768・390・360pxのviewportを測定しました。全幅でページの横overflowなし、表示ボタンの操作領域44px以上、入力controlの未ラベル0件でした。検索0件時の説明・状態filter・閲覧専用の追加/更新不可を確認しました。

Tab/Enterのskip linkと詳細展開、dialogの初期focus・Tab/Shift+Tab循環・Escape終了・呼出ボタンへのfocus復帰・未入力の保存防止が通っています。native dialogからbrowser側へTab移動する挙動を見つけ、端のcontrol間を循環させる処理を追加しました。

実際のcomputed styleから算出した文字contrastは測定対象の最小6.76:1、紫主色と白は9.49:1、検索欄の境界と白は5.74:1でした。今回データに表示されない完了・古い情報・期限超過は一時DOMのstyle sampleで確認し、原本には追加していません。黒4px＋Yellow-300 focus、label・必須表示・mobile dialogのoverflowも確認しました。

node test 10件と実経路HTTP 19項目が成功。原本のrevision・件数・履歴数・SHA-256はDADS適用前後で一致しています。物理mobile機器・他Tailscale端末からのアクセス・全screen readerは未検証です。

## 情報構造の再設計

DADS適用だけで使いやすさを判断せず、利用目的から入口・project・全タスク・task詳細と戻る流れを作り直しました。[ADR-002と検証](ADR-0102-task-navigation.md)を参照してください。現行の私的QAはruntime/qa/redesign/に保存します。

2026-10-08の表示層改修では本文16px・補足14pxを維持し、重複検索・定型注釈・技術IDの常設表示を整理しました。[ADR-003](ADR-0103-readable-ui.md)と[架空fixtureでの可読性QA](../history/ui-readability.md)を参照してください。元の埋込DADS CSSとlicenseを保持し、今回の測定を過去の実データQAや実Tailnetの受入と混同しません。
