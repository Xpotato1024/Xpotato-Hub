# 利用目的からの再設計 / ADR-002

> 文書管理番号 ADR-0102

2026-10-07、本人が行動を見つけ、projectの文脈と根拠を確認し、元の一覧へ戻れることを中心に情報構造を組み直しました。DADSはbutton・input・focus・contrastの土台として使い、旧版の一覧構成を保持する前提は外しています。

## 現行監査で確認した問題

同じ実データ量の旧版をPC 1280×900・mobile 390×844で撮影しました。先頭task行の上端はPC約762px、mobile約861pxで、mobileの初期画面には行動が現れませんでした。本人待ちで絞ってからprojectを選ぶと前の条件が持ち越され、project全体を確認する導線が不明瞭でした。行内の補足と参照IDが広い一覧の中へ展開され、根拠を見た後に戻る操作も明示されていませんでした。

## 情報構造

- **あなたの対応**：原本の本人待ちを入口にし、判断待ち・未確認を切替。次の行動を主文にし、project・状態・task名・担当・期限・最終確認を揃えます。判断待ち全件を本人担当と推定せず、各行の担当を表示します。
- **プロジェクト**：全projectを行で表示し、残件数と各状態の件数を併記。単一の推定project statusを作りません。次の行動は原本順の残件から1件を明示的に抜粋し、projectの全残件へ進めます。
- **全タスク**：検索・状態・完了を含む条件・鮮度・期限超過を組合せて確認。現在の条件と表示件数を常時説明します。状態別表示を業務上の優先順位とは扱いません。
- **task詳細**：次の行動、根拠URL、進捗thread、未取得リンクの説明、補足、担当と期限・確認日・更新日をまとめます。permalinkの代わりにURLを作らず、参照IDはdetailsに畳みます。

日付のある残件はPCの補助列、mobileでは主一覧の後に置き、正式・自主目標・年未確定の候補を区別します。架空の期限、priority、完了、projectの総合評価は追加しません。

## 移動・編集・復帰

hash routeで画面を分け、ページのHTML配信経路は増やしません。project条件は全タスク条件から独立します。taskからprojectへ進んで戻ると、元の条件・scroll位置・focusを復元します。browserの自動scrollと競合しないようmanual restorationを指定し、アプリが復帰を管理します。

状態切替・resetはその場のscrollと操作focusを保持します。画面移動ではh1へfocusを移し、戻る時は呼出したcontrolへ戻します。非操作の見出しのfocusにはtextboxのような枠を付けず、操作controlにはDADSの黒＋黄色を表示します。

編集はlocalhostだけで行います。native dialogの初期focus、Tab/Shift+Tab循環、Escape・キャンセル・browser Backによる未保存入力の破棄を確認しました。既存保存は履歴・backup・revision検証を維持し、新規保存後はそのtaskの詳細へ進みます。確認日と完了根拠のvalidationは既存schemaのままです。

## 実測比較と検証

新版の先頭task行はPC約360px、mobile約343pxでした。mobileの初期画面でも行動と担当が確認できます。この測定は行の上端とviewportを比較したものです。ユーザーの探索時間や操作速度を計測したusability studyではありません。

独立した一時profileのBrave/Chromiumで、本人対応→根拠→project→戻る、検索・絞込・空状態、編集保存・キャンセル・Escape・browser Back・繰返し、新規追加、readonly、keyboardを検証しました。1280/768/390/360/320px × 5画面の25測定でページの横overflowなし・未ラベルcontrolなし・有効buttonの44px未満なし。測定した文字contrastは最小6.76:1です。

UI保存は実データを複製したTemp原本で行い、canonical原本・履歴・backupへは書き込んでいません。既存テストと新しいproject集計テスト10件、実配信HTTP19項目が成功しました。

私的な画像・QA JSON・比較reportはruntime/qa/redesign/に保存し、Gitから除外します。物理mobile、別Tailscale端末、screen readerの全確認、外部リンク先内容の再調査、JSON exportのdownloadは未実施です。DADS全面準拠・WCAG認証・自動同期は主張しません。
