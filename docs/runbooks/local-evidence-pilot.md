# ローカル実行証拠パイロット

隔離した合成データ原本を Web、MCP、ホストで共有する。既存の個人原本や旧版 Hub と共有しない。[ADR-0116](../decisions/ADR-0116-local-evidence-pilot.md) のパイロットでは、業務完了は本人が既存の別操作で記録する。証拠照合と結果の受け入れで業務完了が自動記録されることはない。通常の起動経路ではパイロットのホストと運用者認可を構成しない。

1. 本人が既存の実行登録操作に `evidencePolicy: "local-evidence-v1"`、`environment: "local-future"` と許可済み範囲を指定する。MCP のローカルエージェントは対象タスクにスコープを限定した principal で `hub_execution_claim` を使う。
2. ホスト内の `createLocalEvidencePilot({ dataPath, readCurrent })` を構成する。`approve` に現行 revision、task ID、run ID、許可済みの ref・作業場所・変更前後のツリー・パッチ・必須テストの argv、有効期限を渡す。期限は lease 内とする。結果提出前に承認し、返った `planDigest` を同じ試行の観測に結び付ける。
3. エージェントが `hub_execution_result` で成功を申告すると「観測証拠待ち」になる。ホストが実測した [レシート](../decisions/ADR-0114-delegated-execution-evidence.md) 一式を `submit({ taskId, runId, planDigest, receipts })` で渡す。同じレシート列の再送は台帳を更新しない。異なる再送、旧試行、変更済みの承認根拠、失敗した子プロセスの観測は拒否される。
4. `createServer` の `pilotAcceptance` にホストの `authorize(req, taskId)` と同じ `readCurrent` を注入する。認可済みの本人が「証拠照合済み・本人確認待ち」を開き、ref・パッチと観測を確認して結果を明示的に受け入れる。`readCurrent(binding)` は現行の `binding`、`treeHash`、`patchDigest` を同期的に実測して返す。証拠照合と本人確認の期限は計画と現行 lease の早い方。期限切れや対象の変更時は本人が回復確認し、必要に応じて新規 claim と計画承認へ進む。

観測者と運用者認可の具体的な実装はホストに委ねる。テストの固定ヘッダーは合成 principal 用。ホストは観測したツリーとパッチを使用し、試行と観測の間の作業場所を管理する。台帳トランザクションが排他する対象は JSON 原本。同一ポリシーを扱う Hub だけでその原本を開く。

画面は計画と現行 lease の早い方に達すると「証拠の受入期限切れ」を表示し、本人の受入操作を隠す。照合履歴は保持し、本人の回復確認は引き続き行える。

指定された Node.js で `node --test test/local-evidence-pilot.test.mjs apps/local-hub/domain/delegated-execution-evidence.test.mjs` を実行する。実ファイル・ループバックを使う実行では登録済みの一時領域に `TEMP` と `TMP` を向ける。ファイルとソケットを使えない環境では `HUB_PILOT_MEMORY_TEST=1` と `--experimental-test-module-mocks` を指定すると、同じシナリオで HTTP ハンドラと JSON の再読込を検証できる。固定テストの子 Node.js の終了値は両方で実測する。

## 選択した Node テストの合格を確認する場合

手順 2 の `approve` に `testCriterion: 'node-test-summary-v1'` と `expectedNodeTest: { file, name }` を指定し、`checks.test` にそのファイルを選択する実行の引数列を渡す。`file` はホストが選択したファイルの絶対パス、`name` はそのファイル内のテスト 1 件の正確な名前とする。絶対パスはテスト名に指定できない。

信頼するホストは変更後の同じ `exec` レシートに、実行全体の最終 `test:summary` から得た `nodeTestSummary` と、対応する `test:pass` から得た `nodeTestPass: { file, name }` を入れる。後者は承認済みのファイルと名前に一致する具体的なテストの合格に限る。スキップ、TODO、スイート、ファイル自体の合格イベントは除外する。集計は `success` が真で、`counts` の `tests`、`passed`、`failed`、`cancelled`、`skipped`、`todo` が非負の安全な整数であり、内訳が `tests` と一致する必要がある。合格 1 件以上、失敗とキャンセル 0 件、終了コード 0 を求める。いずれかの証拠が欠けるか条件を満たさなければ、台帳は「観測証拠待ち」に留まる。

合成フィクスチャは独立した Node.js プロセスでイベントを採取し、指定テストの合格、空ファイルの合格イベント、別名の合格、スキップ、TODO、スイート、テスト 0 件、集計欠落を検証する。対象は信頼するホストとフィクスチャに限定し、任意のリポジトリのコードが正しく結果を報告することは保証しない。

## 次フェーズの受入試験案

[ADR-0116 の設計案](../decisions/ADR-0116-local-evidence-pilot.md#次フェーズの設計案)を実装する段階で、合成リポジトリに対して確認する。

1. 編集前に範囲・基準・テストを承認し、編集後に候補を固定する。未承認のパスや異なる基準から作った候補は固定できない。
2. 固定した候補そのものを隔離してテストし、候補 ID と実測結果を照合する。Node テストの条件を指定した場合は、同じ実行の最終集計と承認済みテストの合格も照合する。編集前の結果、別候補の成功、編集後の証拠の欠落、観測提出期限後の新規証拠では受入に進めない。
3. 証拠の照合後に lease を失効させ、Hub を再起動する。本人確認期限の直前は認可済みの本人が受け入れられ、期限到達時は画面と受理ルートの両方で受入不能になる。
4. 候補を置換するか承認範囲・基準を変更した後、旧候補の証拠を送っても受入を拒否する。本人確認済みでも、新たなマージ許可がなければマージに進めない。許可対象の候補またはマージ先が変わった場合も拒否する。
