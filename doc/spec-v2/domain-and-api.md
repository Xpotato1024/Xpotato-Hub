# データと実行契約

## 原本と状態

Projectは名称とID、Taskは目的/完了条件/次行動/責任者/期限/出典を持つ。担当者ラベルと認証principalは別。Task.lifecycleはdraft/ready/in_progress/review_pending/done/paused/cancelled/legacy_unclassified、waitingは待ち相手/理由/対象判断、freshnessは確認日時/確認者として独立させる。

Task.versionは楽観ロック、definitionVersionは目的/対象/完了条件/制約が変更された時だけ増やす。進捗や表示メモの変更だけでは承認を無効化しない。Planはtask/definitionVersion/connection/環境/profile/操作/資源/成果物/制限の不変snapshot。serverがcanonical JSONのSHA-256を作る。object key順の正規化、配列順/Unicode維持、null/欠損/数値の扱いはgolden fixtureで固定し、clientからhashを信用しない。

Grantはplan hash等への本人の許可。ExecutionRequestは一回の承認済み実行要求、Runはその実行と観測。Resultは根拠付き報告、Decisionは本人に求める判断。ResultのsuccessはTask.doneを意味しない。

## 保存の責務

| 集合 | 主な保持内容・制約 |
|---|---|
| principals/connections/project_access | 検証済みidentity対応、接続種別、対象権限、能力証拠、失効時刻、validatedEpoch。復元直後のdelegated read/writeはepoch再確認まで禁止。secretそのものは禁止 |
| projects/tasks | 主体とは独立したID、version/definitionVersion、本文/期限/確認、legacy label |
| proposals/plans | 基準version、提案者、変更案。確定PlanはUPDATE/DELETE禁止 |
| grants | plan/task/connection/hash/範囲/期限/maxRuns/usedRuns/authEpoch、発行・失効の記録 |
| execution_requests/runs | 所有者、fence、状態、statusSource、外部ID、送信ID/内容hash、観測日時 |
| resource_reservations | 同じworktree等の排他キー、所有run、解除根拠。未終端では自動解放しない |
| results/decisions | 提出結果、根拠、本人判断、対象version/hash、解決日時 |
| command_receipts/events/outbox | 再送受付、監査、配送待ちを状態変更と同時commit |
| subscriptions | 対象task、principal、期限、secret参照、配送状態。secret値は外部管理 |
| legacy_imports/legacy_records | 元JSONのhashと全量snapshot、旧ID対応、取り込み日時。切詰め禁止 |

SQLite STRICT table、外部キー、enum CHECK、not-nullを使用する。grants→plansのtask/connection/hash整合は複合キーで保護。未解決requestはtaskごとにpartial UNIQUE、活動中/unknown/reported_completeのrunもtaskごとに一つ。resource_reservationsは未解放のresource keyをUNIQUEにする。権限の期限・失効・epochはApplication Serviceが同一transaction内で検査する。

マイグレーションSQLは順序付き・checksum付きでGit管理し、適用履歴をDBへ保持。未対応のschema versionで起動しない。初回Go実装でDTO/JSON Schema/DDL/golden fixtureを同一変更として確定し、この文書の制約を試験へ写す。ORMは導入しない。

## 実行状態と遷移

| 状態 | 意味と許可遷移 |
|---|---|
| queued | DB受付済み。未送信取消または所有claimへ |
| starting | 管理型への送信中。確実な受付→running、確実な拒否→failed、曖昧→unknown |
| running | 既知実行中。waiting/cancel_requested/終端/unknownへ |
| waiting | 条件・判断待ち。再開/停止要求/終端/unknownへ。待ち=停止ではない |
| cancel_requested | 停止要求の受付。観測された終端まで予約を残す |
| reported_complete | 購読型による終了報告。終端の独立証拠または本人照合まで再実行不可 |
| unknown | 実状態不明。既知IDからの観測/本人照合でのみ解消。新規submit禁止 |
| succeeded/failed/cancelled | 根拠付き終端。業務完了は別の本人受入 |

statusSourceはhub/runtime_observed/agent_reported/owner_reconciled。proposed→approvedは計画の判断、submitted→accepted/rejectedは結果の判断であり、run状態と混ぜない。

worker leaseは観測担当の所有を制御し、外部runの寿命にしない。fenceはHubの古い所有者による更新を拒否するが、外部処理の停止を保証しない。外部がfenceを強制しない場合、その範囲を保証したと表示しない。

## Commandの共通契約

全mutatorはcommandId、reason、対象のexpectedVersionを要求する（新規taskは基準version不要）。認証principal/connectionはserverが付与する。commandIdは接続主体内で一意。同じID/意味内容の再送は同じreceiptを返し、履歴/run/eventを増やさない。内容違いは409。再送判定はversion衝突判定より先に行うが、現在の接続失効・閲覧権限は先に再確認する。

receiptはcommandId/entity ID/確定version/時刻/相関ID。サーバー生成timestampは意味内容hashから除く。失敗時はcode/message/retryable/correlationId/currentVersion?を返し、stack traceを返さない。代表codeはunauthenticated/forbidden/validation_error/version_conflict/idempotency_conflict/already_active/approval_required/runtime_unknown/capability_unavailable。401/403/400/409/503などのHTTPとMCP error応答を対応付ける。

IDは2〜100文字の英数字・`_.:-`、task legacy IDは元の値を保持する。reason/summaryは1〜2000文字、表示用titleは新規200文字、legacy読取は元上限以上、notesは6000文字、URLは2000文字、根拠20件まで。未知fieldを拒否し、本文100KB上限を基本にする。リストはlimit 1〜100、opaque cursor、安定した順序、権限内だけで集計する。page上限やerrorから他taskの存在を漏らさない。

## MCP tools（hub.v1）

全toolは現在の認証主体に対して動作する。readOnly/idempotentのannotationは補助表示であり認可ではない。C=commandId+reason、V=対象expectedVersion。

| tool | 入力 | 出力/責務 |
|---|---|---|
| hub_get_profile | なし | 接続profileのid/name |
| hub_get_capabilities | なし | mode、能力ごとの検証状態/日時、API version |
| hub_get_overview | projectId? | task件数、判断待ち、活動run、observedAt |
| hub_list_tasks | projectId?/query?/lifecycle?/cursor?/limit? | TaskSummary配列、nextCursor、observedAt |
| hub_get_task | taskId | task、最新plan、許可情報、active run、最新result（すべて権限内） |
| hub_get_run | runId | run、最新result |
| hub_get_inbox | projectId?/cursor?/limit? | 対応可能request/decision、cursor、観測時刻 |
| hub_list_activity | taskId/cursor?/limit? | 権限内監査event、cursor |
| hub_create_task | C/projectId/title/purpose/nextAction/acceptanceCriteria | receipt、draft task |
| hub_propose_task_change | C/V/taskId/changes | receipt、pending decision。原本を直接変更しない |
| hub_propose_plan | C/V/taskId/plan | receipt、immutable plan、pending decision |
| hub_request_run | C/V/taskId/planId/grantId | receipt、request。grant/epoch/回数/未解決を一括検査 |
| hub_claim_work | C/V/requestId | receipt、所有run/fence。event_delegate用、適合connectionのみ |
| hub_report_progress | C/V/runId/fence/summary/waiting | receipt、run。所有者一致が必要 |
| hub_submit_result | C/V/runId/fence/outcome/summary/evidence | receipt、result。業務を完了させない |
| hub_request_decision | C/V/taskId/kind/summary/targetId/targetHash/options | receipt、decision。本人へ依頼するだけ |
| hub_request_cancel | C/V/runId | receipt、run。stop権限/能力を再検査、停止済みとは表示しない |

TaskSummaryはid/project/title/lifecycle/nextAction/waiting/deadline/owner label/verifiedAt/versionを含む。task本文からAPI上のprincipal/scope/runtime URLを指定させない。進捗などで実行範囲の変更を受け付けない。

## 本人専用HTTP操作

`POST /api/v1/decisions/{id}/resolve`はdecisionVersion/targetHash/choice/nonce、`POST /api/v1/grants/{id}/revoke`はgrantVersion/nonce、`POST /api/v1/tasks/{id}/accept`はtaskVersion/resultId/runVersion/evidence/terminalProof/nonce、`POST /api/v1/runs/{id}/reconcile`はrunVersion/proof/terminalState/nonceをCに加えて要求する。いずれもowner browser session＋CSRFのみ、MCP非公開。

結果受入はterminalProofを同時に確認できれば一つの本人操作でTask.doneへ確定できる。Taskの目的/完了条件が変わっている場合や終端が不明の場合は拒否し、最新内容を提示する。差戻しは理由を記録し、新しい実行は必要な計画/許可を確認してから作る。

## 外部配送

送信許可のlinearization pointは、認可/epoch/版を検査してrequestをdispatch_committedにするDB commitである。このcommitとgrant失効は単一writerにより順序を確定する。失効が先に確定すれば外部送信しない。dispatch commitが先なら、その後にHTTP packetが未送信でも「実行開始を許可済み」として失効側が観測/停止対象へ登録する。送信直前の追加確認で中止できれば中止するが、その再確認と実ネットワーク送信の無競合までは保証しない。

外部通信中にDB transactionを保持しない。dispatch_committedはExecutionRequestの状態（Runはstarting）として永続化し、worker再起動では同じsubmit keyを照合する。失効response/監査にはalreadyCommittedRunIdsを含め、未送信requestの拒否と既開始相当の取消を区別する。A11はbarrierを用いて両順序を再現する。

Hermes driverはcapabilities/submit/observe/requestStopの四責務。submitには保存済みrun ID/submit key/固定payload hashを渡す。曖昧な応答後は確認済みidempotency期間内の同一key再送か既知外部ID照合だけ。保持期限が不明/超過したらunknownに留める。[S09]

Eventsはhub.work.available / hub.decision.required / hub.result.ready / hub.run.attention_required。actionGeneration単位で集約し、progress自体ではAIを起こさない。同じeventの再送はID維持、fresh署名時刻。2xxは配送ackであり仕事開始/成功ではない。購読空白期間はinbox/監査で照合し、対応しないcursor replayを約束しない。[S03]
