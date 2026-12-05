# 既存UIの可読性QA

> 2026-10-08 の表示層改修時の測定と再現手順です。測定条件と当時の結果を記録しています。

[ADR-003](../decisions/ADR-0103-readable-ui.md)の表示層変更を、架空fixtureで検証します。データschema、保存payload、実行状態、認可、通信経路は旧仕様のままです。

## 再現手順

Node.js 22以上と独立headless Chromium系ブラウザを使用します。追加のruntime/devDependencyは不要です。CDP clientはNode組込WebSocketを使用し、自分で起動したbrowserとprofileにだけ接続します。fixture HTTPは`127.0.0.1`のOS割当portです。通常profileや4317/4319には接続しません。

```powershell
node scripts/qa-readability.mjs --phase=before '--browser=C:/Program Files/BraveSoftware/Brave-Browser/Application/brave.exe'
# baselineでbeforeを採取し、表示層の変更後にafterを採取する
node scripts/qa-readability.mjs --phase=after '--browser=C:/Program Files/BraveSoftware/Brave-Browser/Application/brave.exe'
node --test
node scripts/check-text.mjs
```

再実行時はbeforeを改修後UIで上書きしないでください。browserのpathは実環境に合わせます。今回のChromiumは`Chrome/154.0.8037.58`、Nodeは`v24.14.0`です。初回比較は制限されたworkerのQA browserで採取しました。最終再検証は通常のWindows環境で、ブラウザsandboxを無効化せずCPU描画・独立profileで実施済みです。QAスクリプトに`--no-sandbox`は含めません。

一時物はOS TEMPの`codex/xpotato-hub/readability-20261008`以下に閉じ込めます。Node試験でもTEMP/TMP/TMPDIRをこのrootのtestsへ設定してください。スクリプト終了時に自身のbrowser/serverを終了し、証拠の保存後にtask専用TEMPを削除します。QA証拠はGit対象外の`runtime/qa/readability/`へ保持します。

`scripts/readability-fixture.mjs`は短文・長文・改行なし文字列、正式/自主目標/候補/未設定の期限、未確認/古さ、全業務状態、実行準備/claim/進捗/承認待ち/接続待ち/結果確認/失敗/回復/受入を生成します。空状態とerrorは同じ架空DB/HTTPの制御だけで作ります。個人原本を読み込む入口はありません。比較日時は`2026-10-08T00:00:00.000Z`、fixtureのSHA-256をbefore/afterに保存します。明示確認の保存時刻は旧backend契約どおりserverの現在時刻です。

## 測定の定義

- viewport: PC 1280×900 / 1440×900、mobile 390×844 / 360×800 / 320×780、768×900。対応・プロジェクト一覧/詳細・全タスク・カンバン・短文/長文タスクの7画面を測定。
- `firstTaskTop`: `.task, .project-row, .execution-card`の最初のrender済み行のdocument上端px。行がない画面はnull。
- 完全表示行数: 行の上端がsticky header下端以上、下端が初期viewport下端以下。部分表示は数えない。
- 静的説明の可視文字数: `.page-description, #action-heading, .date-rail > p, .preview-label, .sync-line > span:first-child, footer, .detail-facts > p, .waiting-note, .static-note`。画面全体のrender済み説明をUnicode文字単位で数える。空白、sr-only、閉じたdetails、タスク本文/データ値、操作label、必須警告、実際の待ち理由、readonlyの操作説明を除外する。viewportより下の説明も含める。候補selectorと各要素の文字数をJSONへ保存する。
- 横overflow: `max(0, document.documentElement.scrollWidth - document.documentElement.clientWidth)`。最終検査はscrollbar幅を除くclientWidthで検出する。初回beforeの旧測定式もJSONに保持する。
- 主要target: button、非checkbox入力、select、textarea、summary、主ナビ/brand、実行行動リンク、checkbox labelの矩形の幅と高さの最小値。小さい本文inline linkとcheckbox本体は別扱い。未ラベルは表示中のinput/select/textareaにlabel/aria-label/aria-labelledbyがないもの。
- 200%テキスト: 既存computed font-sizeを一括取得してから各要素を2倍にする。画面ごとに文書を新規loadし、累積拡大を防ぐ。1280/320幅の全7画面と両dialogを測る。端末のzoomやiOSの文字拡大と同一だとは主張しない。

## 実測比較

| 画面・幅 | 先頭行px before→after | 完全表示行 | 静的説明文字 | 先頭短縮 |
| --- | ---: | ---: | ---: | ---: |
| あなたの対応 1280 | 360→211 | 4→6 | 107→11 | 41.4% |
| 全タスク 1280 | 500→340 | 3→5 | 67→6 | 32% |
| 実行台帳 1280 | 521→374 | 3→4 | 119→6 | 28.2% |
| あなたの対応 390 | 403→282 | 2→3 | 107→11 | 30% |
| 全タスク 390 | 655→547 | 1→1 | 67→6 | 16.5% |
| 実行台帳 390 | 686→554 | 0→1 | 119→6 | 19.2% |
| あなたの対応 320 | 403→282 | 2→2 | 107→11 | 30% |
| 全タスク 320 | 675→547 | 0→1 | 67→6 | 19% |
| 実行台帳 320 | 727→554 | 0→0 | 119→6 | 23.8% |
| あなたの対応 768 | 360→263 | 3→5 | 107→11 | 26.9% |
| 全タスク 768 | 500→392 | 2→4 | 67→6 | 21.6% |
| 実行台帳 768 | 521→426 | 2→1 | 119→6 | 18.2% |

「あなたの対応」は全幅で先頭20%以上短縮。静的説明は107→11文字（89.7%減）です。全文を削除するのでなく、通常表示に不要な説明を用途付きdetailsへ集約しました。

先頭20%短縮の未達: プロジェクト詳細 390px (17.3%)、全タスク 390px (16.5%)、実行台帳 390px (19.2%)、プロジェクト詳細 360px (17.3%)、全タスク 360px (19%)、実行台帳 360px (19.2%)、プロジェクト詳細 320px (19.3%)、全タスク 320px (19%)、プロジェクト詳細 768px (19%)、実行台帳 768px (18.2%)。カンバン768幅の完全表示行数は2→1で、横並びを縦方向へ変えた影響があります。必要な事実や操作を削って数値だけを満たすことはしません。

全42画面で横overflow0、未ラベル0、主要target最小44px。200%テキスト拡大14画面、両dialog、details展開も横overflow0。17検証群と新旧静的資産の8組合せが成功。文字contrastの測定sampleは最小6.04:1です。

[Git管理の測定値・source hash・未達一覧](ui-readability-metrics.json)に証拠を残します。全画像と生の測定はGit外runtime/qa/readabilityへ保存。これはsynthetic fixtureの幾何・操作試験であり、探索速度や視線誘導の効果を人で計測した結果ではありません。

## 検証範囲と限界

Node回帰試験（HTTP、readonly predicate、security、保存、実行台帳、隔離mock MCPを含む）とブラウザ試験を区別します。実接続のMCPや通知は試験しません。`scripts/verify-direct-view.mjs`は個人runtime設定と稼働経路を参照するため、今回の禁止境界では実行しません。実Tailnet経路の合格を架空HTTP/readonly試験から推定しません。

キーボードのskip link、Tab/Shift+Tab、Esc、呼出元focus、hash/browser戻る、filterとscroll復帰、追加/更新/明示確認、入力不備、通信error、register→claim→progress→result→accept、readonlyで操作を表示しないこととHTTP書込拒否、DB不変を検証します。結果確認だけでは業務状態を完了へ変えません。details展開時の長文URL・参照ID・履歴も320幅で確認します。文字contrastは表示sampleの実computed colorと背景から算出し、focusは黒4px＋Yellow-300の表示を確認します。

物理iOS/Android、screen reader、全browser、200%端末zoom、タッチ精度、探索時間、視線追跡、他端末からの実Tailnet閲覧は未検証です。実装workerで拒否されたWSL Git検査は統合担当が実施し、保護backendの差分なしとgit diff --checkを確認しました。Node 36件は統合担当も再実行済み。GitHub CIの実行結果とは分けて扱います。

## 新backendへ引き継ぐ表示上の条件

Go等の新backendへ表示層を移す場合も、今回の資料はschemaや通信経路の新仕様を定めません。既存HTML/CSS/vanilla JSの役割とfixture acceptanceを引き継ぎます。

- tokens: `--accent`, `--muted`, `--line`, `--surface`, `--font-family-sans`とDADSのkey/neutral/error/focus色。本文16px、補足14px、主要target44px、4/8/12/16/24/32pxの余白を保持。
- DOM: header/navと`aria-current`、main/h1、list/listitem、次の行動button、状態文字label、label付き検索/filter、根拠と期限、native details/summary、native dialogとstatus/alertを保持。技術IDが通常表示へ再流入しないようにする。
- acceptance: 架空fixtureの事実が省略されず、全幅と200%拡大で横overflow/未ラベル0、主要target44px以上、readonly拒否、focus/scroll/戻ると確認操作の旧契約が維持されること。実行状態と業務完了の分離を保持する。

## 無停止配備

旧版の隔離コピーを引数に `node scripts/qa-static-compatibility.mjs <baseline-directory> <browser>` を実行します。新旧HTML/JS/CSSの全8組合せで起動・旧検索・board/詳細・キーボードによる編集dialog開閉を確認します。混在中の全視覚配置を最適化したとの主張ではありません。実配備はCSS→JS→HTMLの順に各fileをatomic replaceし、server/store/model/原本/processは変更しません。新HTMLには非表示の旧ID、新JSには旧検索がある時のhandlerを残します。
