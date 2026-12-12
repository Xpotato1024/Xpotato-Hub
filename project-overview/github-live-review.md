# GitHub レビューのローカル起動

通常の `review.html` では模擬レビューを開きます。GitHub の PR を表示するには、運用者が以下の環境変数を設定して、リポジトリのルートから `node project-overview/server.mjs` を実行します。

- `HUB_GITHUB_CANARY_ENABLED=1` と `HUB_GITHUB_LIVE_REVIEW_ENABLED=1`
- `HUB_GITHUB_INSTALLATION_ID`、`HUB_GITHUB_REPOSITORY_ID`、`HUB_GITHUB_OWNER_ID` に承認済みの ID
- `HUB_GITHUB_INSTALLATION_TOKEN` に対象の 1 リポジトリに限定した読み取り専用のインストールトークン
- `HUB_GITHUB_TOKEN_INSTALLATION_ID` にトークンのインストール ID、`HUB_GITHUB_TOKEN_EXPIRES_AT` に有効期限（ISO 8601）

トークンはサーバープロセスに環境変数として渡します。更新時は新しい環境変数でサーバーを起動し直します。`http://127.0.0.1:4173/review.html?source=github&pr=<PR番号>` を開きます。`<PR番号>` は対象リポジトリの正の整数に置き換えてください。同じリポジトリ内にベースとヘッドがある PR を表示できます。

このサーバーは起動した端末で運用者本人だけが使うループバック専用です。ポート転送、トンネル、リバースプロキシなどで別の端末に転送したり、ネットワークに公開したりしないでください。ブラウザーの同一オリジン制約などの保護は、同じ端末上のプロセスがサーバーに直接リクエストを送ることを防ぎません。

サーバーは GitHub App の対象リポジトリと PR を取得前後に照合します。取得上限とタイムアウトは canary と共通です。自動再試行はありません。画面には取得時点で GitHub が返したチェック結果と、コミットに報告された実行状況を表示します。チェック結果が見つからなかった場合と、情報を取得できなかった場合は表示が異なります。どのコミットがテストされたか、マージに必要なチェックをすべて通過したかは確認していません。

同じ方法で起動した実レビューで、PR 情報の取得後に「変更ファイルを表示」を押すと、チェック結果が空の場合も変更ファイルを取得できます。固定のリポジトリ ID と同じ読み取り専用トークンを使い、ファイル取得前後でインストールの対象範囲、リポジトリと所有者の ID、PR の ID、ベースとヘッドの SHA を照合します。照合に失敗した場合はファイルを表示しません。PR を開き直して最新の情報を取得してください。

表示するファイルは GitHub REST API の先頭ページの最大 30 件です。PR が報告した変更ファイル数とページ情報から、一覧が先頭ページに限られる場合を表示します。各ファイルを開くと GitHub が返したテキストパッチを確認できます。パッチが応答に含まれない場合や、表示上限（1 ファイル 8 KiB、全体 64 KiB）に達した場合は、その旨を表示します。変更ファイル取得時の GitHub 応答は 1 応答あたり 1 MiB まで読み取ります。

GitHub REST API の変更ファイルはコミット SHA で固定して取得できません。前後の照合は観測した値の変化を検出するためのものです。表示内容が特定の SHA の完全な差分であることや、PR をマージできることは確認していません。

## Hub に組み込まれたローカルレビュー

上記の 1 リポジトリ限定の読み取り専用設定に加えて、`HUB_LOCAL_REVIEW_REPOSITORY` に GitHub 上の正式な `OWNER/REPO` を設定します。リポジトリのルートからソース版を `node server.mjs` で起動し、タスクの `sourceUrl` には正式な HTTPS PR URL（`https://github.com/OWNER/REPO/pull/123`）を指定します。

CI と変更ファイルの取得では、PR の読み取り前と取得後にリポジトリ名を大文字・小文字も含めて照合します。一致を確認できない場合、API は詳細を含まない `503`（`{"status":"unavailable"}`）を返します。

この設定はソース版のローカル起動専用で、バイナリ版と Cloudflare には影響しません。レビューは起動した端末からのみ利用でき、GitHub への書き込みは行いません。

架空タスクからローカルレビューを開き、承認済みの使い捨てリポジトリで PR head の CI と変更ファイルを確認する場合は [GitHub App でローカルレビューを読み取り検証する](github-local-smoke.md) を参照してください。

## Actions の失敗ジョブを開く

単独レビューで失敗ジョブへのリンクを表示する場合は、起動時に `HUB_GITHUB_LIVE_REVIEW_FAILED_JOB=1` を設定します。ソース版 Hub では `HUB_LOCAL_REVIEW_REPOSITORY` も設定し、`/local-review/review.html?source=github&pr=<PR番号>` を直接開きます。タスク詳細から開くレビューと修正メモの受付を有効にした Hub では、通常のチェック一覧を表示します。

追加の GET には対象リポジトリに限定した既存のトークンを使います。失敗ジョブの取得には Actions の読み取り権限が必要です。オープン中の PR で、対象ワークフローの現在の head に対する実行が 1 件であり、その最新試行の失敗ジョブと個別チェックが一致する場合に **GitHub で失敗したジョブを開く** が表示されます。確認中に PR や試行が変わった場合や読み取り権限が不足している場合は、取得済みの CI 一覧だけを表示します。

リンクはクリックすると GitHub のジョブ詳細を開きます。確認は単独レビューを開いたときに一度だけ行い、自動ポーリングやジョブの再実行は行いません。

## テキストの修正メモを受け付ける

上の Hub 設定に、以下の環境変数を追加してソース版 Hub を起動します。設定ごとに対象は 1 タスクです。台帳は端末の所有者だけが読める `runtime/` などに置きます。初回に `node scripts/review-intake.mjs init ABSOLUTE_DB` で新しい台帳を作ります。

| 設定 | 値 |
| --- | --- |
| `HUB_REVIEW_INTAKE_DB` | 初期化した SQLite 台帳の絶対パス |
| `HUB_REVIEW_INTAKE_TASK_ID` | 対象タスクの ID |
| `HUB_REVIEW_INTAKE_OPERATOR_KEY` | 運用者が生成した 32 バイトの乱数を小文字の 16 進数で表したキー。Hub と運用 CLI にだけ渡す |

1. localhost の概要で対象タスクの詳細を開き、「PR をレビュー」を押します。
2. 「Hub への修正メモ」に「スマホでここが見づらい」などと書いて「保存」を押します。原文が表示され、「文脈確認待ち」になります。
3. 運用者の補足を待つか、すぐに原文を渡す場合は「補足を待たずに送る」を開き、「直接送出」を押します。「状態を更新」で結果を確認できます。

台帳はプロジェクト、タスク、GitHub のインストール・リポジトリ・所有者・PR の ID、base/head の完全な SHA に結び付きます。保存・送出・試験実行の前に、Hub が既存の読み取り権限で PR が開いていることと対象版を再照合します。版が変わった場合は新しいレビューを開きます。通常の保存では試行を割り当てません。補足からの送出と直接送出が競合した場合、先に確定した方だけが同じタスクの次の試行を作ります。

### 運用 CLI

`node scripts/review-intake.mjs operator PORT` の標準入力に UTF-8 JSON を渡します。CLI の接続先は localhost に固定されます。GitHub の認証情報は Hub の読み取りプロセスにだけ渡します。キーの所持者は設定したタスクを扱えます。別端末への転送や外部モデルへの転送はこの経路に含まれません。

- `inspect` には `operation`、`taskId`、`baseSha`、`headSha` を指定します。返る `scope.scopeId` と原文を確認します。
- `supplement` には同じ 4 項目と `scopeId`、`supplement` を指定します。元の文面は変更できません。重要な不明点がある場合は `unresolved` に列挙すると、補足を保持したまま確認待ちになります。解消した根拠を確認してから空配列を渡すと送出します。
- `run` には同じ 4 項目と `scopeId` を指定します。固定の算術試験で受領し、返すレシートに原文・送出された補足・対象のハッシュと結果 `42` を記録します。同じ版と台帳を使うと再起動後も結果を再取得できます。

`supplement` の例です。出典、そこで確認した事実、修正箇所の解釈は運用者が判断して記入します。

```json
{
  "source": {
    "kind": "human-clarification",
    "reference": "レビュー中の確認メモ",
    "evidence": "幅 390 px で修正メモの保存ボタンが画面外に出た"
  },
  "interpretation": "修正メモの保存ボタンの配置を確認する",
  "unresolved": []
}
```

`source.kind` は `human-clarification` または `review-observation` です。Hub が照合するのは対象の PR と版です。補足本文の事実確認は運用者が行います。既定の試行はローカル台帳内の固定フィクスチャで完結し、原文は算術処理の入力にしません。

`node --test apps/local-hub/review-intake.test.mjs` で架空データを使った HTTP と台帳の通し検証を実行します。既存の Edge または Chromium の絶対パスを `HUB_INTAKE_TEST_BROWSER` に指定すると、概要からレビューを開いて送出するブラウザー試験も実行します。ブラウザーの一時プロファイルはテスト用一時保存先に作られます。

### 運用者が立ち会うローカル修正


運用者が所有する承認済みの独立 checkout を、レビュー受付台帳と一対一で使います。運用中は同じ checkout を使う他のプロセスを止めます。

| 設定 | 値 |
| --- | --- |
| `HUB_REVIEW_CORRECTION_CHECKOUT` | 承認済み単独 checkout の絶対パス。レビュー済み PR head の detached HEAD を使えます。 |
| `HUB_REVIEW_CORRECTION_GIT` | 既存の Git 事前確認に対応するネイティブ Git の絶対パス。Windows では Git 2.53 と checkout 内の `core.autocrlf=false` を使用しました。 |
| `HUB_REVIEW_CORRECTION_FILE` | 所有者が指定したルート直下の小文字の `.txt` 一つ。最大 16 KiB の追跡済み通常ファイルで、UTF-8、LF、BOM なしを扱います。 |
| `HUB_REVIEW_CORRECTION_EXPECTED_SHA256` | 所有者が承認した完成バイト列から運用者が事前に計算した SHA-256（小文字 64 桁）。 |

1. レビュー画面で原文を保存します。曖昧なら運用 CLI の `supplement` で未解決項目を記録します。人が明確にした補足を `unresolved: []` で送出するか、文脈確認が不要な場合は画面で直接送出します。
2. 運用 CLI に `taskId`、`baseSha`、`headSha`、`scopeId`、送出時の `attemptId` と `operation: "start-correction"` を渡します。Hub が PR を再観測し、同じ HEAD の clean checkout を検査して台帳の排他を取得します。HTTP 202 の `handoff` に対象版、ファイル、原文、補足、送出記録が入ります。引き渡しは開始に成功した一件だけに返ります。
3. 運用者が引き渡しを確認し、Hub の外で承認済み checkout を作業先に指定して native Codex を起動します。GPT-6.2 Sol を指定し、書き込み先を workspace に限定する実効サンドボックスを確認します。ワーカーのネットワークを無効化し、モデル接続には CLI 本体の認証を使います。Hub キー、GitHub 資格情報、外部連携、push/deploy 権限をワーカー環境に渡さず、承認昇格も無効にします。試行が失敗または拒否された場合は停止し、台帳と checkout を照合します。
4. ワーカーの終了後、同じ識別子と `operation: "finish-correction"` を渡します。Hub は Git diff、HEAD、変更パスと、承認済み SHA-256 に対するファイルの実バイト列を独立に測定します。成功レシートには版と試行の識別子、差分とファイルの SHA-256、検査結果が入ります。差分は専用 checkout に未ステージのまま残ります。
5. ローカル測定が通り、App の HTTP 503、タイムアウト、観測期限切れで照合を完了できない場合、試行は `pending-verification` になります。運用者は checkout をそのまま保ち、App が復旧してから同じ識別子で `finish-correction` を再送します。Hub は checkout を再測定し、保存した差分とファイルの証拠が一致し、リポジトリと開いている PR の識別子、base、head を新しい観測で照合できたときだけ成功レシートを一度発行します。完了後の再送には保存済みのレシートを返します。再確認は運用者の操作で行い、ワーカーの再起動や App の自動ポーリングはありません。
6. `observe-correction` は同じ識別子で台帳の状態を読み出します。PR の移動・クローズ、対象や権限の不一致、無効な観測、ローカル測定の失敗は `needs-reconciliation` になります。元の原文、補足、試行を保持し、測定済みの証拠があれば `unpromotedEvidence` に残します。以前の head が戻っても、この状態から成功レシートは発行されません。

`running`、`pending-verification`、`needs-reconciliation` が残っている間は新しい開始を止めます。開始応答を失った場合は `observe-correction` で照合します。プロセスの停止と checkout を運用者が確認した後、同じ識別子の `abandon-correction` で試行を終了できます。Hub は checkout の復元を行いません。旧プロファイルの開始中の記録がある場合は、切り替え前に旧版で照合を済ませます。

Hub が実行するのは固定引数の読み取り専用 Git と組み込みのバイト検査です。送出本文からコマンドや検査結果を受け付けません。デーモン、自動起動、Runner の自動配布や結果回収、GitHub への書き込みは対象外です。次に Runner へ統合する場合は、実効隔離を確認した起動と、ワーカーから独立した検証器による測定結果の回収を Runner の claim/start/result に接続します。

実ファイルと Git diff の回帰試験は `HUB_GIT_TEST_EXE` に対応する Git の絶対パスを設定し、`node --test apps/local-hub/correction-revision.test.mjs apps/local-hub/review-intake.test.mjs` で実行します。

### 登録済み Runner への修正引き渡し

この経路は既定では無効です。信頼できる同一プロセスのホストが、検証済み grant アダプターと独立した結果証拠の読み取りを明示的に組み込む場合だけ有効です。通常の Runner CLI を起動するだけでは有効になりません。現在の実編集経路はホストに結び付いた MXC アダプターに限られ、汎用 CLI の機能ではありません。

- 運用者は対象の Runner 名・証明書指紋、リポジトリと PR、レビュー試行、完全な HEAD、対象ファイル、完成バイト数・SHA-256、grant の有効期間を事前に承認します。Runner 側のローカル承認と専用 checkout も一致させます。
- レビュー画面で原文を保存し、必要な補足を確定して送出後、同じ試行の `start-correction` で登録済み Runner に引き渡します。開始期限はリリースから最大 5 分で、grant の有効期間内にも収めます。
- `dispatch-pending` は送出未確定、`dispatched` や受領済みは引き渡しを示すだけで、修正の完了ではありません。`observe-correction` で独立した結果証拠と状態を確認します。
- 応答や受領確認（ACK）が失われた場合は、新しい試行を作らず、同じリリースを照合・再送します。再起動時も未決着の引き渡しを解決するため、変更していない同じ grant アダプターと証拠リーダー、元の各 DB を使います。
- 失効後は結果を自動受理しません。対象版の変更、古い証拠、権限不一致や取得不能時は完了と見なさず、元の記録と checkout を保持して運用者が照合します。以前の版に戻っただけで古い証拠を採用しません。
- 照合できないときは作業を止め、対象・権限と新しい観測を確認します。安全確認を無効化したり、別の CLI を追加して未決着の試行を通したりしません。

#### 公開 PR を使った実証

- `synthetic service state`。ローカルタスク、台帳、GitHub App インストール ID、チェック観測は試験用です。PR の状態と版は公開 API で再取得し、専用のネイティブ clone で [PR #1](https://github.com/Xpotato1024/hub-github-fixture/pull/1) の HEAD `0e8c0a9c01d22e3c69f501977006fd81e2fe2e15` を確認しました。
- 「マーカー、もう少し分かりやすく。」を保存し、未解決時の直接送出が拒否されることを確認しました。既存の `review-ready` を残し、次行に `operator-supervised` を追加するという補足で送出しました。native Codex CLI 0.172.0 に `gpt-6.2-sol` を指定し、MXC workspace で一ファイルの変更を観測しました。CLI の実行イベントにプロバイダー側の確定モデル ID は含まれませんでした。
- task は `operator-supervised-public-proof-2`、attempt は `correction:1150503fba799039d92cbc02d427a0cfce0f5ec828ec2034ded4ee1f87ab25d8` です。Hub の開始前 HEAD、期待バイト列、一ファイルの未ステージ差分の各検査が成功しました。対象は `integration-marker.txt`、diff SHA-256 は `f4ed56f665143ee39ee2dfd175b8a80556476bdfed2abdb4fea89a3bba3b49a1` です。別途 `git diff --check` と `review-ready` の完全一致行を確認しました。

#### 実 GitHub App を使った独立受入確認（Dot、19:15 JST）

- 公開フィクスチャの PR #1、完全な head SHA `0e8c0a9c01d22e3c69f501977006fd81e2fe2e15` を、対象フィクスチャだけに読み取りアクセスを持つ実 GitHub App で照合しました。そのアクセスは確認後に取り消されました。[対象 PR](https://github.com/Xpotato1024/hub-github-fixture/pull/1)
- 運用者の立ち会いのもと、MXC 上の native Codex がローカルの `integration-marker.txt` に `operator-supervised` の行を追加しました。同じ試行で三つの観測を測定し、diff SHA-256 は `f4ed56f665143ee39ee2dfd175b8a80556476bdfed2abdb4fea89a3bba3b49a1` でした。
- 作業範囲はローカル checkout の一行修正と App による読み取り照合でした。リモートのフィクスチャへの書き込み、自動オンボーディング、Runner の起動は行われませんでした。
