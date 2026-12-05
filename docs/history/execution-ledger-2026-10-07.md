# カンバンと実行台帳のローカル準備

> 2026-10-07 の実装・検証記録です。現在の操作には [実行台帳の操作・回復](../runbooks/execution-ledger.md) を参照してください。

2026-10-07に公式一次資料を確認した。今回の到達点はローカルのソフトウェア準備と隔離mockの検証であり、実際の「Hub登録→MCP Events→dot→既存cloud task→Hub結果」の接続受入ではない。

## 実装と原本

LLM-01の `D:\Xpotato-apps\xpotato-hub` を再利用した。Node 22以上、追加依存なし。本人の操作画面は `http://127.0.0.1:4317/#board`。既存tailnet入口 `http://<TAILNET_IPV4>:4319/#board` は同じGET/HEAD allowlistの閲覧専用で、`/api/execution` と `/mcp` を通さない。

単一原本は `runtime/data/tasks.json`。既存44件、業務状態、revision39、履歴38件とbackup38件には初期化・推測・移行書込みを行っていない。読み取りだけでは `workflow` フィールドを生成しない。既存項目は「実行台帳に未登録」と表示する。業務状態の完了5件と実行結果の確認済みは別の概念である。

最初の明示更新時に同じJSONへ `workflow.version=1`、items、commands、eventsを追加する。業務task IDを共用し、task本文と実行履歴を別々に保つ。業務更新と台帳更新は同じ排他lock・revision検査・バックアップ・atomic renameを使う。履歴のbefore/afterは業務taskを保持し、台帳差分はexecutionBefore/executionAfterに併記する。秘密値・rawメール・個人金融・内部memoryを入れない。

UIはカンバン、検索、project・実行状態filter、task詳細、登録・計画・claim・進捗・session参照・結果提出・本人確認・回復操作、run履歴とevent logを持つ。未登録44件を巨大カードに自動展開しない。各行から元の業務詳細へ戻れる。

## 操作手順

1. localhostでtask詳細の「実行台帳へ明示登録」を開く。環境、担当種別、許可範囲、次action、更新理由を記入する。既存の許可が未確認なら承認checkboxは外したままにする。登録は接続や実行権限を新設しない。
2. 本人が既存許可の根拠と接続先を確認して計画を更新する。許可と待ち理由なしの項目だけclaimできる。UIのclaimは `local-owner/human`、既定leaseは5分。処理の起動はしない。
3. 実際に許可済みの経路で進めた結果を、所有runへ進捗・取得済みsession ID/URL・待ち理由とともに記録する。session参照は受動的な記録であり、Hubがsessionを開始・停止した証拠ではない。
4. 所有runへ成功・失敗・中止、根拠URL、次actionを提出する。成功は本人の結果確認待ち、失敗・中止は原因確認待ち。業務状態は変えない。本人が結果を検証した後も、業務を完了にするには既存の「明示更新」で最終確認と完了根拠を記録する。
5. lease期限切れ・切断・失敗時は、旧sessionの状態・停止・残る結果を確認する。「回復・再試行を本人確認」で根拠とretry可否を記録する。実行中の旧sessionが未確認なら回復操作はしない。retry許可は次のclaimを可能にするだけで、処理を起動しない。

画面はleaseを1秒ごとに再判定する。台帳や外部情報を自動同期しない。dialog入力は期限変化でも保持する。別端末・MCPの更新は「再読込」で取得する。

## 共通toolと安全な再送

`store.execute` が `/api/execution` とMCPの共通mutator。本人の業務更新は `/api/tasks` と `hub_task_update` が `store.mutate` を共有する。MCP principalは将来の認証adapterから渡す。request本文、clientInfo、forwarding headers、task文章でprincipalを選ばない。現在のlocalhost編集は既存のloopback/same-origin境界による本人操作で、OSユーザーを独自認証したものではない。

実装toolは `hub_tasks_list`, `hub_task_get`, `hub_events_log`, `hub_task_update`, `hub_delegation_contract` と `hub_execution_register/plan/claim/progress/result/reconcile/accept`。業務状態の変更、登録・計画・回復・結果確認はhuman専用。dot/agentは許可されたtaskだけ読め、登録済みの担当種別・範囲でclaimし、自分のrunだけ更新できる。

claimはcross-process lockとrevisionで原子的に取得し、run ID・fence・principal・有効leaseを後続更新で照合する。通知の順番や重複は実行の根拠にしない。通知後にはread toolで原本・許可・状態を再確認する。

通信切断後の同じ操作には同じcommandIdと内容を再送する。成功responseが消失しても履歴/event/runは増えず、既存receiptを返す。内容を変えるなら新しいcommandId。古いrevisionは409で拒否し、自動上書きしない。失敗・期限切れ・session終了から自動再実行しない。

lockは `runtime/data/tasks.json.lock`。process crash後に残ったlockを時間だけで削除・奪取しない。まずlockのPIDと所有process、実行中session、保存原本・backupの整合性を確認し、Hubの所有processを止めてから対象lock一つを手動回復する。他のprocessやファイルをまとめて削除しない。

## MCP Eventsの準備範囲

公式[OpenAI MCP Events](https://developers.openai.com/plugins/build/mcp-events)はdots、protocol `2026-07-28`、同一認証endpointでのtools/eventsとHTTPS webhookを案内している。HTTP側の一次資料は[MCP2.0](https://modelcontextprotocol.io/specification/2026-07-28/basic/transports/streamable-http)。

`mcp-server.mjs` は認証adapter必須のfactoryとdispatcherのみ。CLI listener、port設定、credential、公開endpoint、実subscriptions、callback senderは用意していない。現在のapp serverへ `/mcp` は追加していない。localhostのisolated fixtureでtoolsと `server/discover`, `events/list/subscribe/unsubscribe` を同じendpoint上に通した。per-request protocol metadata、HTTP protocol header、JSON-RPC IDとresultTypeを検証する。外部受入前には選んだ認証・HTTP transportの完全な契約検証が必要で、現fixture factoryを公開用serverとして扱わない。

eventsは `hub.task.changed` と `hub.execution.changed`。購読filterは明示taskId一つ。通知はeventId/name/timestamp/cursorと、taskId/project/revision/operation/actorIdだけを含む。task本文・根拠本文・session詳細・秘密値は送信payloadへ含めない。本文を必要とするdotは認証済みread toolから取り直す。本文はデータであり、実行権限やシステム指示ではない。

`mcp-events.mjs` は外部socket/fetch/DNSを持たない隔離mock。予約済み `https://callback.invalid` のdummy receiver以外は拒否する。固定dummy secretはtestにしか存在せず、実credentialを作成・設定・送信していない。mockのsubscription/delivery snapshotは注入された隔離adapterに保存でき、実callback URLやsecretをtasks.jsonに保存しない。

mockでは決定的subscription ID、challenge検証、短いverification cache、finite TTL、refresh・unsubscribe、Standard Webhooks HMAC、短いkey rotation、署名対象bodyの固定、event ID維持、fresh署名時刻、bounded backoff、410/413停止、権限失効停止を検証した。継続購読だけwatermarkを維持し、期限切れ後の再購読ではgapをreplayしない。cursorはnull。中断中のeventはHubの永続event logで確認する。2xxは受信ackでありdotの処理成功ではない。

## 次の接続gate（この段階では未設定）

| 対象 | 接続前に具体的に決めて承認する内容 |
|---|---|
| private MCP経路 | LLM-01の専用loopback `/mcp` listen先、対象ChatGPT workspace/Platform organization、経路・利用主体。既存4319のreadonly境界は拡張しない。公開repo/公開hostingなし。 |
| 認証と権限 | 認証方式、validator、実principal ID→human/dot/agent→許可task IDsの対応、期限・失効処理、credential保管場所。値をこのrepoやtask JSONへ入れない。 |
| Events購読 | 購読task IDs、上記2eventのどちらか、送信する5項目、TTL、保持期間、notification先のdotとworkspace。現在は購読対象ゼロ。 |
| callback | ChatGPTから返る実HTTPS callback URL、署名secretの保管・rotation、接続時DNS検証/public-IP固定/TLS/redirect禁止、outbound HTTPS許可、verificationとdelivery logの保存先。実装済みmockをそのまま実senderへ切り替えない。 |
| dotの委譲 | 認証principal、既存cloud tasksの実tool/対象environment、taskごとの既存許可と範囲、session参照・fence・commandIdの返却契約。イベント受信だけで実行許可を広げない。 |
| end-to-end受入 | synthetic task一つで登録→実notify→原本再確認/claim→許可環境で限定委譲→進捗/結果→本人検証。重複・切断・失効も確認してから個人taskを対象にする。 |

`hub_delegation_contract` は有効な所有claimに対する受動データ。環境と既存許可、task ID、revision、run ID/fence/leaseを返す。dotは実環境の権限を別途確認して既存cloud tasksへ委譲する。Hubに汎用shell、任意コマンド、auto executorはない。

[Secure MCP Tunnel](https://developers.openai.com/api/docs/guides/secure-mcp-tunnels)は一次資料を調査しただけ。private MCPへのoutbound経路の候補だが、対象workspace/organization・tunnel利用権限・runtime keyなどの設定と、MCP Eventsのoutbound callbackは別に必要となる。インストール、tunnel作成、起動、credential設定、firewall/ACL/service変更を行っていない。dotsでの実経路は受入未確認である。

## 起動・検証・成果物

`powershell -NoProfile -File scripts/run.ps1 start` で既存localhost+readonly processを起動。`status`/`stop`は記録した所有processだけを対象にする。OS service登録はない。既存[README](../../README.md)と[起動・移行・rollbackの手順](../runbooks/local-operations.md)のアクセス制約を維持する。

検証は `node --test test/*.test.mjs` と `node scripts/check-text.mjs`。個人原本を書かず、synthetic tmpdir/copyで検証する。UI QAと秘密値のないスクリーンショットは `runtime/qa/execution/`。本ファイルとQA reportにソフトウェア準備・mock確認・実接続未受入を区別して記録する。

最終検証：コード35/35、実ブラウザ12操作・14 layout、JavaScript例外0、既存readonly19 HTTP probeと追加経路5拒否。独立レビューのP1/P2は修正後に再確認し残件なし。個人原本と旧38 backupのbyte一致を確認。QAレポートの7画像も実ブラウザで読込確認した。別端末からの閲覧・本物のMCP/dots/委譲は未受入。
