# 論理ワークスペースのバックアップ

`index.mjs` は単一ワークスペースの論理データをエクスポートし、空の対象への復元を計画・適用します。v1 の対象は下記の項目に限ります。既存システムのスキーマとの対応付けは呼び出し側が行います。

- エンベロープは `format`（`hub-workspace-logical`）、`version`（`1`）、`payload`、`digest` の4項目です。
- `payload` は `workspaceId`、`claimIds`、`approvals`（`approvalId` と `claimId`）、`journal`（`receiptId`、`recordedAt`、`outcome`）の4項目です。配列は必須で、それぞれ最大512件です。IDは小文字ASCII英数字を単一のハイフンで区切れる1〜64文字で、各配列のレコードIDは一意です。承認は同じ出力内の申請IDを参照します。履歴レシートの日時は `YYYY-MM-DDTHH:mm:ss.sssZ` のUTC、結果は `succeeded` または `failed` です。
- UTF-8で最大256 KiBです。JSONはオブジェクトのキーを昇順に並べ、配列順を維持し、余分な空白を入れずに出力します。`digest` は残りの3項目を同じ規則で直列化したUTF-8バイト列のSHA-256を小文字16進数にした値です。破損検出に使い、作成元の真正性は保証しません。読み込み時は正規形式との一致も要求するため、重複キーや余分な空白を含む入力は拒否します。

`exportBackup(payload)` には、呼び出し側が一貫性を確保したスナップショットから上記の項目だけを渡します。IDに秘密値を入れないでください。実行許可、権限付与、リース、実行中ジョブ、接続資格情報、配信待ちデータは形式の対象外です。`planImport(text, store)` は形式とダイジェストを検証し、空の対象用の使い切りプランを返します。`applyImport(plan)` が渡す置換データでは、申請、承認、履歴レシートを `reconciliation` に格納し、履歴レシートに `historical-receipt` を付与します。照合資料として扱い、実行系への入力や現行の承認に転用しないでください。

ストアの `readTarget()` は `{ empty, generation }` を返します。対象の空判定には、論理データと対象に属する運用状態の両方を含めてください。`replaceIfEmpty({ expectedGeneration, replacement })` は、空状態と世代の一致を確認し、全体置換と世代の進行を一つの原子的操作で確定します。確定時に `true`、競合時に無変更で `false` を返します。両メソッドは同期または非同期で実装できます。世代は再利用しない非負の安全な整数とし、対象を変更するすべての書き込みで進めます。プラン作成後に競合した場合は、対象を改めて確認するため新しいプランが必要です。ソースの凍結と書き込み先の切り替えは呼び出し側のオーケストレーションで行います。

保管時の暗号化はこの形式の外で提供します。ユーザーデータを既定でアップロードすることはありません。

`sqlite-reconciliation.mjs` は復元リハーサル用の専用ストアです。呼び出し側が新規の使い捨て SQLite データベースを用意し、`RECONCILIATION_SCHEMA` を適用した `DatabaseSync` を `openReconciliationStore(db)` に渡します。ファイルの作成、初期化、接続の終了は呼び出し側が行います。本番のユーザーデータベースは使用しません。

専用ストアは、空の復元先1件を管理し、ワークスペースIDと照合資料を保存します。`BEGIN IMMEDIATE` で書き込みを確保し、空状態と世代の一致を条件に復元を確定します。

`node --test packages/hub-backup/index.test.mjs packages/hub-backup/sqlite-reconciliation.test.mjs` で、インメモリストアと模擬実行系に加え、SQLite の再オープン後の永続化と接続間の競合を検証できます。
