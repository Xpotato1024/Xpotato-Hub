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

運用者本人が所有する専用の検証リポジトリで使います。上記のレビュー対象リポジトリ ID に対応する単独 checkout の絶対パスを `HUB_REVIEW_CORRECTION_CHECKOUT` に、その環境の Git 実行ファイルの絶対パスを `HUB_REVIEW_CORRECTION_GIT` に指定します。この checkout と台帳は一対一で運用し、試行中は他のプロセスで checkout を変更しません。checkout の HEAD はレビュー済み PR head と一致し、追跡対象は UTF-8・LF の通常ファイル `verification.txt` 1 つだけとします。開始時の内容は `This is teh verification text.` と末尾の改行です。

1. 原文を保存し、補足付き送出または直接送出を確定します。補足に未解決項目がある間は、解決した補足を登録するまで確認待ちになります。
2. 運用 CLI の `queue-correction` に `taskId`、`baseSha`、`headSha`、`scopeId`、送出時の `attemptId`、`profile: "local-verification-text-v1"` を渡します。対象ファイルと訂正はプロファイルで固定されます。
3. 同じ運用 CLI で `run-correction` に同じ識別子を渡します。`profile` はキュー登録時の項目です。Hub は Runner の claim 判定を使って台帳に開始を記録し、HTTP 202 を返してからローカルで実行します。再送時は記録済みの状態が返ります。設定中は算術試験の `run` を停止します。
4. `inspect` で結果を確認します。成功レシートには task・attempt・repository・PR・reviewed head の識別子、Git が観測した編集直前の clean HEAD、変更パス、実際の Git diff の SHA-256、実行した検査名を記録します。訂正した `This is the verification text.` は checkout に未ステージの差分として残ります。

PR を再観測できない場合や checkout が対象版と一致しない場合、成功レシートは記録されません。中断などで `running` や `needs-reconciliation` が残ったときは運用者が台帳と checkout を照合します。この状態では新しい開始を拒否し、自動再実行や差分の巻き戻しは行いません。実行は Hub 内のローカル処理で、既存のリモート Runner の接続・登録設定は不要です。

実ファイルと Git diff を検証する試験は、`HUB_GIT_TEST_EXE` に Git 実行ファイルの絶対パスを設定して `node --test apps/local-hub/correction-revision.test.mjs apps/local-hub/review-intake.test.mjs` で実行します。PR の観測には架空データを使います。
