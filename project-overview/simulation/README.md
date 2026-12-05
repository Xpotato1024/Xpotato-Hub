# Hub の模擬レビューを試す

Sim #122 に修正意見を残し、修正版を再レビューするデモです。Codex と Claude の成果がそろうと Gemini が受け取れます。模擬レビューを承認した時点で PR は開いたままです。マージまで試すには、現在の版の CI 成功、Gemini への合流、期限内の模擬マージ許可が必要です。

すべての操作はプロセス内のメモリーに記録され、終了すると消えます。GitHub のアカウント、実在の担当者、実際の承認・マージ権限はこのデモの対象外です。

## 実行

アーカイブの展開先で Node.js 24 を使用します。インストールやビルド作業は不要です。

```sh
node project-overview/simulation/demo.mjs
node project-overview/simulation/demo.mjs --feedback "表に測定単位を追記してください。"
node project-overview/simulation/demo.mjs --merge
node --test --test-isolation=none project-overview/simulation/domain.test.mjs project-overview/simulation/session.test.mjs
```

通常は模擬マージの直前まで再生します。`--feedback` で自分のデモ用本文を指定でき、`--merge` を付けると模擬マージまで進みます。最後に巻き戻しと初期化の結果を表示します。時計は開始時を 0 秒とする整数です。1 秒で Sim の Codex と Claude が並行して作業を始め、2 秒で Codex は終了、Claude は観測途絶になります。この時点でどちらの成果も届いていません。同じ 2 秒で成功する CI は **Device #122** のものです。

## UI から操作する

次の例は、このフォルダーと同じ位置にある ES モジュールから実行できます。

```js
import { createSession } from "./session.mjs";
import { SIM } from "./fixtures.mjs";

const session = createSession();
session.advanceTo(2);
const displayed = session.frame();
const target = displayed.state.tasks[SIM.taskId].target;
const saved = session.dispatch({ type: "hub.feedback", target, text: "表に測定単位を追記してください。" });
if (saved.ok) {
  const id = saved.event.data.id;
  session.deliver(id, "silent"); // 模擬アダプターから応答なし。本文はローカルに保留
  session.deliver(id, "ack");    // 模擬受領を独立したイベントとして記録
}
const tip = session.frame().length;
session.seek(displayed.cursor); // 入力直前の時点を表示
session.seek(tip);              // 入力と受領を含む末尾に復帰
```

ボタンには**表示した版の `target` と表示した許可の ID** を保持してください。クリック時に最新版へ差し替えると、利用者が見ていた版を検証できません。拒否されたら返された状態から再描画します。本文は改行と前後の空白を含めて保存します。ブラウザー側では `textContent` などのテキスト表示を使います。

マージボタンの有効判定には `decide(displayed.state, command)` を使えます。戻り値が `sim.denied` なら `data.code` に理由があります。この呼び出しはログを変更しません。実際のクリックでは `session.dispatch(command)` が現在の状態で再判定します。

| UI の文言例 | 操作と表示条件 |
| --- | --- |
| 意見をデモに記録 | `hub.feedback`。保存直後は「ローカルに記録・模擬受領待ち」 |
| 模擬アダプターで受領 | `deliver(id, "ack")`。「模擬アダプター受領済み」は対応する本文の `delivery === "acknowledged"` のときだけ |
| この版に修正を依頼（模擬） | `hub.requestChanges`。意見の本文とレビュー判定はそれぞれ記録する |
| 修正版のレビューを開始 | `hub.requestReview`。表示対象を模擬ソースが作成した版に合わせる |
| この版を模擬承認 | `hub.approve`。レビュー結果を「模擬承認済み」と表示 |
| この版を模擬マージ | `hub.merge`。成功イベントを受けて「模擬マージ済み」と表示 |

### セッション API

| メソッド | 結果 |
| --- | --- |
| `frame()` | `{ state, events, cursor, length }`。先頭から `cursor` 件の状態とイベント、ログ全体の件数。返り値は呼び出し側で変更できるコピー |
| `dispatch(input)` | UI の `hub.*` コマンドを判定してログに追記 |
| `mock(input)` | ラン観測、成果、版、CI、模擬許可の入力口。各入力は下表の `mock*` コマンドに限定 |
| `deliver(feedbackId, outcome)` | 同期式の模擬配送。`"silent"` は受領記録を作らず、`"ack"` は指定された記録への応答を生成 |
| `advanceTo(to)` | 現在から指定秒まで進め、通過した時刻の fixture を順番に適用。同時刻では配列順。範囲は 0〜1,000,000 秒 |
| `seek(cursor)` | ログ先頭から指定件数を再適用。過去を閲覧中は追記できない。`seek(frame().length)` で末尾へ戻る |
| `reset()` | ログ、入力した本文、時計、fixture の再生位置を初期化。同じ順序の入力から同じイベント列を再現 |

操作結果は `{ ok, state, event?, code? }` です。業務ルールによる拒否も `sim.denied` として追記され、状態の連番だけが進みます。範囲外のカーソルや不正な入力口など、セッション操作のエラーは `ok: false` と `code` を返します。`advanceTo` の成功は時計が指定秒に達したことを示します。途中の fixture がすでに古い版を参照していた場合、その観測の拒否理由はログに残ります。リセット後は表示中の対象と ID を取得し直してください。連番と ID の有効範囲は 1 回の再生です。

### 入力とイベント

`fixtures.mjs` が模擬ソース、`session.mjs` がソース・配送・時計とログを接続します。`domain.mjs` は純粋関数の `initialState()`、`decide(state, input)`、`reduceEvent(state, event)` を公開します。状態を初期化して `events.reduce(reduceEvent, initialState())` を呼ぶと同じ時点を再構成できます。順序・型・前提が壊れた受理イベントを直接渡すと `TypeError("INVALID_EVENT")` になります。実行時の入力には上のセッション API を使います。

コマンドは `{ type, ...引数 }`、イベントは `{ seq, at, type, data }` です。`seq` は 1 から始まる通し番号、`at` は模擬秒です。イベント名の接頭辞は発生源を示します。以下の「対象」はすべて `target: { taskId, repositoryId, prNumber, head, base, revision }` です。タスクは `taskId`、PR は `repositoryId` と正整数の `prNumber` の組で識別し、操作時には 6 項目すべてを照合します。`head` と `base` は不変の模擬コミット参照、`revision` は 1 から始まる版番号です。

| コマンド | 引数 | 受理イベント |
| --- | --- | --- |
| `hub.feedback` | 対象、`text`（空白だけを除く 1〜2,000 UTF-16 コード単位） | `hub.feedbackRecorded` |
| `hub.requestChanges` | 対象 | `hub.changesRequested` |
| `mockReview.authorRevision` | 更新前の対象、新しい `head` と `base`（少なくとも一方を変更） | `mockReview.revisionAuthored` |
| `hub.requestReview` / `hub.approve` | 対象 | `hub.reviewRequested` / `hub.reviewApproved` |
| `mockRuns.observe` | 対象、`agent`（`codex` / `claude` / `gemini`）、`status`（`running` / `ended` / `missing`） | `mockRuns.observed` |
| `mockWork.publish` / `mockWork.join` | 発行は対象と `agent`（`codex` / `claude`）、合流は対象 | `mockWork.outputPublished` / `mockWork.joined`。合流の `data.agent` は `gemini` |
| `mockCI.report` | 対象、`status`（`pending` / `passed` / `failed`） | `mockCI.reported` |
| `mockPolicy.grantMerge` | 対象、現在の `approvalId` | `mockPolicy.mergeGranted` |
| `hub.merge` | 対象、現在の `approvalId` と `permissionId` | `hub.mergeSimulated` |
| `mockTransport.ack` / `clock.advance` | アダプター専用。`feedbackId` / `to` | `mockTransport.acknowledged` / `clock.advanced` |

`data` は受理した引数を保持し、本文・承認・CI・許可には `data.id` も付きます。拒否イベントは `{ action, code, target? }` を持ちます。ソースによる版の更新後は `state.tasks[taskId].target` で更新後の対象を取得できます。画面に使う値は各タスクの `runs`、`outputs`、`joined`、`review`、`approval`、`ci`、`permission`、`merged` と、セッションの `state.feedback` です。依存関係の定義は `domain.mjs` の `workflow.branchAgents` と `workflow.joinAgent` にあります。

### 判定の読み方

- `changesRequested` からは模擬ソースの版更新を経て `needsReview` へ進みます。再レビュー開始で `inReview`、承認で `approved` になります。head または base の更新で以前の承認・CI・許可・並列作業の成果が失効します。元の本文と受領記録は元の版に残ります。
- Codex と Claude の明示的な成果発行が同じ版に 1 件ずつ必要です。ラン終了・観測途絶・時間経過では成果が増えません。`OUTPUTS_REQUIRED` は成果不足、`JOIN_REQUIRED` は Gemini への合流待ちを示します。このデモでタスクを完了表示にする条件は `merged === true` です。
- 承認は初回 CI 待ちでも記録できます。模擬許可には有効な承認と現在の CI 成功が必要です。成功の観測から **30 秒** で CI は `stale` になり、承認も失効します。CI 失敗や成功後の再実行でも承認を失効させます。新しい CI 成功だけで過去の承認は復活しません。
- 模擬許可には対象、承認 ID、CI 観測 ID、有効期限が付き、発行から **10 秒** で失効します。CI の更新や許可の再発行でも古い許可は使えません。期限ちょうどは失効済みです。`STALE_TARGET` は表示していた版の不一致、`PERMISSION_REQUIRED` は許可の不足または失効です。

進捗マップの Sim・Device からは、公開用リポジトリ ID と PR 番号でサンプルを選べます。マップ上の観測時刻・CI と、このセッションで生成する版・成果・許可は別々に管理します。[マップからの操作手順](../README.md)も参照してください。
