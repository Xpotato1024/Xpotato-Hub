# 合成レビュー演習

[index.html](index.html) をブラウザーで開きます。ファイルを直接開けるよう、ページにはセッションの ES モジュールとスタイルを収録しています。インストールやサーバーの起動は不要です。操作は開いているページのメモリー内で完結します。

## まず試す操作

1. **結果表の単位**（Sim #122）を開きます。r1 の抜粋は「所要時間　12」です。もう一つの課題 **観測条件の記載**（Device #122）は、PR 番号が同じでも独立した対象です。
2. 例文で **意見を送る** と「送信直後 · 未達」になります。**応答なし** で未達を再現し、**受領する** でその意見への模擬受領を記録できます。本文は編集でき、空白のみの入力を除く 1〜2,000 UTF-16 コード単位です。
3. **修正を依頼** → **新版を作る** と、確認中の r1 の承認が止まります。**新版を開く** で r2 の抜粋「12 秒」を確認し、**再レビュー** を選びます。表の抜粋と例文は課題ごとに用意した見本です。
4. **模擬 CI** を開き、**失敗を記録** して承認が止まる理由を確認します。**成功を記録** → **この版を承認** で、表示していた r2 の承認を記録します。初回の CI 待機中もドメインの規則により承認できます。
5. 承認で演習を終えられます。統合まで試す場合は **任意の模擬マージ** を開き、同じ版で CI 成功、**成果を合流**（Codex・Claude → Gemini）、**許可を発行** をそろえて **模擬マージ** を選びます。期限切れを試すには、マージの前に **＋30 秒** を使います。CI と承認が失効し、再レビューが必要になります。

**操作履歴** で各イベントの対象・本文・受領 ID などを展開できます。**前へ／次へ** は両課題に共通のログを 1 件ずつ再生します。**末尾** で操作に戻り、**初期化** で両課題の演習を最初から始めます。

## 進捗マップに組み込む

配布版のマップでは、`application/review-route.mjs` が選択タスクの PR 観測を公開用リポジトリ ID と PR 番号で照合します。対応する演習がある場合、`review.mjs` が解決済みの演習 ID を渡します。

```js
mountReviewLab(host, {taskId: target.taskId, fixedTask: true});
```

この画面では 1 つの PR に対象を固定します。Codex と Claude には版ごとの成果の提出欄があり、両方を提出すると Gemini に合流できます。初期化すると同じ PR の r1 に戻ります。

以下は単体ラボのように両方の演習を選べる画面を組み込む例です。`project-overview/styles.css` と補助スタイル `simulation/ui/lab.css` を順に読み込み、表示先を `<section id="review-panel"></section>` とします。

```js
import { createSession } from "./simulation/session.mjs";
import { mountReviewLab } from "./simulation/ui/lab.mjs";

const session = createSession();
const lab = mountReviewLab(document.querySelector("#review-panel"), { session });

// 選択欄で指定された演習 ID（SIM.taskId または DEVICE.taskId）を渡す。
function onExerciseSelected(exerciseId) {
  return lab.selectTask(exerciseId);
}

// マップが同じセッションに観測を追加したときに呼ぶ。
function onMapObservation() {
  lab.refresh();
}

// マップの表示先を閉じるときに呼ぶ。
function onPanelClosed() {
  lab.unmount();
}
```

- `mountReviewLab(host)` は専用セッションを作り、課題選択から開始します。`{ session, taskId }` を渡すと、指定した合成課題から開けます。
- `selectTask(taskId)` は選択できたら `true`、未知の ID なら `false` を返します。受け付ける識別子は [fixtures.mjs](../fixtures.mjs) の `SIM.taskId` と `DEVICE.taskId` です。
- `refresh()` は表示を更新し、確認中の版を保持します。head・base・版が変わると旧版を明示し、利用者が **新版を開く** と新しい対象に切り替わります。クリック時にはセッションが表示時の対象・承認 ID・許可 ID を再判定します。
- `unmount()` はこのラボの要素と入力途中の本文を片付けます。呼び出し側で保持したセッションは引き続き利用できます。外部からセッションを初期化・交換するときはラボもマウントし直します。

## 再生成と検証

Node.js 24 で、このフォルダーから実行します。ビルダーは [session.mjs](../session.mjs)・[domain.mjs](../domain.mjs)・[fixtures.mjs](../fixtures.mjs)、ラボのモジュール、既存の Tailwind 配布 CSS と補助 CSS を読み、`index.html` を生成します。

```sh
node build-page.mjs
node --test --test-isolation=none lab.test.mjs offline.test.mjs ../session.test.mjs ../domain.test.mjs
```

実ブラウザーの寸法は [layout-check.html](layout-check.html) で測定します。サーバー経由で開くと隣の単体ページを自動で読み込みます。ディスクから直接開いた場合は、このラボの `index.html` を選びます。幅 320・390 CSS px、文字サイズ 100%・200% で、承認前後の寸法と位置を確認できます。Node テストではセッションと画面の操作、配布 HTML 内のモジュール、生成結果の一致を検証します。

配布 ZIP はコピー先の `project-overview/simulation/ui/` に重ねられる配置です。単体で試す場合は、展開した `index.html` をそのまま開けます。
