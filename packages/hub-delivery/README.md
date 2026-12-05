# Hub Delivery R2

`delivery.mjs` は Codex、Claude、Gemini で共通の配信プロトコルと純粋な reducer を提供します。`delivery.test.mjs` の依頼、送信元、run、結果はすべて合成データです。アダプター名は接続先を区別するラベルで、例は各 SDK の実装や呼び出し方法を示すものではありません。

## 依頼と受領記録

- `enqueue` は依頼本文を不透明な文字列として保持し、`requestId`、`repoId`、`base`、`head`、`scope`、`sender`、`provider`、`idempotencyKey` とともに固定します。`requestId` はコレクション全体で一意です。冪等キーの名前空間は `sender` と `provider` の組です。同一入力の再登録は `duplicate`、同一識別子で内容が変われば `conflict` です。
- 対象スコープは `AGENT` です。配信状態はマージ権限を付与しません。
- 受領記録は依頼本文を除く全フィールド、`runId`、`eventId`、種別を照合します。受信側は、本文の自己申告とは独立に認証した `principal.sender` と `principal.provider` を reducer に渡します。
- 最初の `accepted` で run を固定します。`applied` は `resultRef`、`failed` は `failureCode` を必須とする別の受領記録です。run を固定する前に届いた完了通知は拒否され、照合後に再提示できます。
- 過去の受領記録も保持します。同じ `eventId` と内容の再送は `duplicate`、同じ ID で内容が変われば `conflict` です。遅れて届いた別 ID の受領記録は `stale` として記録し、確定した結果を上書きしません。

## 送信と照合

1. ポートが利用できない場合は `provider` を省略して `dispatch` を評価します。依頼は `queued` のまま保留されます。
2. ポートが利用できる場合は `createLocalAdapters(transport)` で選んだポートの `provider` を `dispatch` に渡します。呼び出し側は返された状態を同じ依頼の最新状態として確定し、その遷移が発行した `effect` をポートに一度渡します。同時に処理する場合も、状態の確定と effect の取得を依頼ごとに直列化します。
3. 注入した `transport(effect)` は同期または非同期で `{ principal, receipt }` を返せます。呼び出し側はこれを `receipt` アクションで評価します。`accepted` が示すのはリモートキューへの登録までです。実行の開始や完了は確認できていません。
4. 応答がタイムアウトした場合や送信後に結果が不明な場合は `acceptance_timeout` を使います。受理後に完了の応答が途絶えた場合は `receipt_timeout` を使います。いずれも `reconciling` となり、照合結果が得られなければ `status_unavailable` で `unknown` になります。認証済みの受領記録が後から届けば照合できます。

送信を予約した後は、タイムアウト後も含めて新しい送信 effect を発行しません。将来再送を扱うには、送信先での状態確認か、対象キーに対する重複排除の保証を検証する必要があります。Codex、Claude、Gemini の対象 SDK については、キュー受理と完了の区別、run ID とイベント ID の安定性、送信元の認証方法、状態照会、冪等キーの適用範囲と有効期間、受領記録の形式と順序をいずれも未検証です。実 SDK への接続は注入する transport 側の責務です。

リポジトリルートから `node --test packages/hub-delivery/delivery.test.mjs` でインメモリの合成シナリオを検証できます。
