# ローカル実行証拠パイロット

隔離した合成データ原本を Web、MCP、ホストで共有する。既存の個人原本や旧版 Hub と共有しない。[ADR-0116](../decisions/ADR-0116-local-evidence-pilot.md) のパイロットでは、業務完了は本人が既存の別操作で記録する。証拠照合と結果の受け入れで業務完了が自動記録されることはない。通常の起動経路ではパイロットのホストと運用者認可を構成しない。

1. 本人が既存の実行登録操作に `evidencePolicy: "local-evidence-v1"`、`environment: "local-future"` と許可済み範囲を指定する。MCP のローカルエージェントは対象タスクにスコープを限定した principal で `hub_execution_claim` を使う。
2. ホスト内の `createLocalEvidencePilot({ dataPath, readCurrent })` を構成する。`approve` に現行 revision、task ID、run ID、許可済みの ref・作業場所・変更前後のツリー・パッチ・必須テストの argv、有効期限を渡す。期限は lease 内とする。結果提出前に承認し、返った `planDigest` を同じ試行の観測に結び付ける。
3. エージェントが `hub_execution_result` で成功を申告すると「観測証拠待ち」になる。ホストが実測した [レシート](../decisions/ADR-0114-delegated-execution-evidence.md) 一式を `submit({ taskId, runId, planDigest, receipts })` で渡す。同じレシート列の再送は台帳を更新しない。異なる再送、旧試行、変更済みの承認根拠、失敗した子プロセスの観測は拒否される。
4. `createServer` の `pilotAcceptance` にホストの `authorize(req, taskId)` と同じ `readCurrent` を注入する。認可済みの本人が「証拠照合済み・本人確認待ち」を開き、ref・パッチと観測を確認して結果を明示的に受け入れる。`readCurrent(binding)` は現行の `binding`、`treeHash`、`patchDigest` を同期的に実測して返す。証拠照合と本人確認の期限は計画と現行 lease の早い方。期限切れや対象の変更時は本人が回復確認し、必要に応じて新規 claim と計画承認へ進む。

観測者と運用者認可の具体的な実装はホストに委ねる。テストの固定ヘッダーは合成 principal 用。ホストは観測したツリーとパッチを使用し、試行と観測の間の作業場所を管理する。台帳トランザクションが排他する対象は JSON 原本。同一ポリシーを扱う Hub だけでその原本を開く。

指定された Node.js で `node --test test/local-evidence-pilot.test.mjs apps/local-hub/domain/delegated-execution-evidence.test.mjs` を実行する。実ファイル・ループバックを使う実行では登録済みの一時領域に `TEMP` と `TMP` を向ける。ファイルとソケットを使えない環境では `HUB_PILOT_MEMORY_TEST=1` と `--experimental-test-module-mocks` を指定すると、同じシナリオで HTTP ハンドラと JSON の再読込を検証できる。固定テストの子 Node.js の終了値は両方で実測する。
