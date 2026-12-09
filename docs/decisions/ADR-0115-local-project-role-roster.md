# ローカルのプロジェクト別担当者名簿

- 日付：2026-12-05
- 状態：提案
- 適用範囲：[ADR-0118](ADR-0118-local-assignment-advisor.md) の担当候補提示に渡す、ローカルの読み取り専用入力。

## 判断

`buildProjectRoleRoster({ project, observations, nowMs })` は、呼出元が出典を確認した二つの JSON 相当の入力から `{ agents, issues }` を返す。`agents` と同じ `nowMs` を `adviseAssignments` に渡す。候補提示に必要なタスク、計画、依頼者、元実装者の確認は [ADR-0118](ADR-0118-local-assignment-advisor.md) に従う。

| 入力 | 責務 |
| --- | --- |
| プロジェクト設定 `project` | `projectId` と `actors` を明示する。各 actor は安定した `id`、一つの `runnerId`、対応する `roles`、上限 32 の `capacity`、`{ repoId, role, scope }` の一覧、役割別の本人見積もり `estimatedMinutes` を持つ。リポジトリ・役割・作業スコープは完全一致で照合する。レビューの元実装者 ID には同じ actor ID を使う。 |
| 稼働観測 `observations` | 各行は `projectId`、actor の `id`、`runnerId`、`status`、`heartbeatMs`、`inUse` を持つ。`active` で観測時刻以前かつ 60 秒以内の行が一つあり、設定上の空き枠がある actor を残す。観測が省略された actor は候補から外す。観測に未定義のフィールドがあれば不正な行として扱う。 |

actor ID と runner ID は名簿内で一意とする。複数ホストの担当者は、各 actor に重複のない安定した runner ID を設定できる場合に同じ名簿に載せられる。一人の actor に対する複数の観測は、同一内容でもすべて除外する。別プロジェクトの観測は当該プロジェクトの照合に使わない。重複、不正、未登録、観測なしなどの理由は `issues` に返す。

観測の診断に actor ID を含めるのは、行自身の `projectId` が対象プロジェクトと一致し、actor ID が有効な場合に限る。不正な行でも、所属が一致すればこの規則で診断する。別プロジェクトの行は `foreign-project`、所属が欠落または無効な行は `invalid-observation` とし、どちらも `actorId` は `null` とする。

関数はメモリ上で候補を計算する。設定や観測の読取元と照合責任は呼出元にあり、永続化、資格情報、接続確認、外部通信、MCP 操作、リポジトリ権限の付与、起動、担当確定は対象外とする。

## 架空の例

`atlas` プロジェクトで、架空の「Aster Works」用 actor `aster` を実装、「Lumen Desk」用 actor `lumen` をレビューに登録する。両者とも `fictional-org/atlas` の `docs` スコープを使い、容量を各 1 枠、本人見積もりをそれぞれ 12 分と 8 分とする。`runner-aster` の新鮮な空き観測だけがあれば、advisor は実装に `aster` を提示し、レビューは候補なしとする。サービス名はこの例での呼称とする。

GitHub 上で `fictional-org` がリポジトリを所有し、`@fictional-org/docs-team` が `CODEOWNERS` に登録されていても、名簿の役割と候補は上記の設定と観測から決まる。組織のアクセス権とコードオーナーへのレビュー依頼は GitHub 側の設定で管理する。
