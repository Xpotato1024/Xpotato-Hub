# 構成と技術選定

## 最小構成

本人ブラウザは本人用HTTP API、ChatGPT/Dots/HermesはMCPへ接続する。いずれも同じApplication Serviceを呼び、認可・版検査・状態遷移・DB transactionを共有する。決定的workerがDB内outboxと既知runを処理し、Hermes adapterまたはEvents senderへ渡す。Hub自身にモデル推論ループは置かない。

最初は一つのGoプロセス、一つのSQLite原本でよい。HTTP待ちにgoroutineを使うが、書込みtransactionは短く直列化する。呼出ごとにcontext/deadlineを渡し、停止時は新規dispatchを止めて処理中transactionを安全に終える。外部runはプロセスの寿命と同一視しない。

## 採用技術

| 領域 | 採用 | 選択理由/制約 |
|---|---|---|
| バックエンド | Goの導入時にサポートされる修正済み安定版 | Windows/Linuxの成果物をCIで作成。具体版はgo.mod/toolchain/CIへ固定 [S06] |
| HTTP | 標準net/http | 小規模なAPIにframeworkを増やさない。body/header/timeouts/rate limitを明示 |
| MCP | 公式modelcontextprotocol/go-sdk | 2026-07-28対応を適合試験で確認。v1.7.0以降が資料上の対応基準 [S05] |
| DB | SQLite WAL / database/sql / modernc.org/sqlite | CGO不要を基準にWindows/Linuxで同じdriver。実SQLite版を起動とCIで確認 [S07,S08] |
| 契約 | Go DTO＋JSON Schema 2020-12、明示SQL | DTO/Schema/fixtureを同一PRで照合。JSのZod/Fastifyは次期backendに持ち込まない |
| UI | 現行DADS部分採用のHTML/CSS/vanilla JS | Goのembedで配信可能な静的資産。データ取得/command呼出を表示処理から分離 |
| worker | DB outbox＋通常のGoコード | Redis/Kafka/別LLM cronなし。再送規則と状態照合を決定的にする |
| テスト | go test、race、fuzz、httptest＋Playwright | 状態系列/障害注入/OS間復元、既存UIの操作回帰を分担 |
| 認証 | ブラウザCloudflare Access、MCP OAuth、内部接続別資格情報 | 同じトークンをすべての入口で使わない [S01,S04] |

SQLiteの単一writer制約に対して、書込専用DB poolは1接続、reader poolは小さく制限する。foreign_keys=ON、WAL、synchronous=FULL、busy_timeout=5000msを初期設定とし、全接続への適用と競合時の有界待機を試験する。network call中にtransactionを保持しない。[S07]

負荷からPostgreSQLが必要と確認された場合は再評価するが、タスク件数や「AIが複数」という理由だけでDBサービスを増やさない。同時複数ホストwriter・高可用性が必要になった時が主な再検討条件。

## コードの責務

| ディレクトリ案 | 責務 | 禁止依存 |
|---|---|---|
| cmd/hub | 起動、終了、依存の組立て、CLI | 業務ルールの複製 |
| internal/domain | task/plan/grant/runの型と純粋遷移 | HTTP、SQL、vendor SDK |
| internal/app | command/query、認可、transaction境界 | 生のvendor応答をUIへ流すこと |
| internal/store/sqlite | SQL、migration、backup、receipt/outbox | 外部HTTP通信 |
| internal/httpui | ブラウザ認証、CSRF、API、静的配信 | 独自の業務認可 |
| internal/mcp | tools/events、protocol適合、主体の解決 | 本人専用grant APIの公開 |
| internal/adapters/hermes | 能力検査、submit、observe、stop | Hub全DBアクセス、任意接続先 |
| internal/events | 購読、署名、配送、SSRF防御 | task本文から通知先を生成 |
| internal/worker | queue/観測の実行、再開管理 | 汎用shell/LLM推論 |
| internal/platform | Windowsサービスと将来のOS統合 | domainへのWindows依存 |
| public | tokens、DOM構造、UI、API adapter | DB/credentialへの直接アクセス |

これは依存方向の契約であり、一機能一packageや空のinterfaceを量産する指定ではない。実装初期はdomain/app/store/httpの縦切りで開始し、実アダプターが必要になった段階でファイルを分ける。

## UIの引継ぎ契約

DADSの色・focus・label・見出し・可変幅、次の行動を主文とする一覧、関連情報の段階表示を保持する。現行の測定fixture/ブラウザ操作を新HTTP adapterでも再実行する。主要文字を小さくしたり、内容を切り捨てて密度を上げたりしない。

新APIではpublic内のデータ取得と保存payload変換だけを一か所にまとめる。旧JSON形式の互換APIと新schemaを永続的に並立させない。旧API adapterを残す場合も、移行期間限定・一つの書込正本・終了条件付きにする。CSSや表示componentは旧schemaに依存させない。

## 能力の差を隠さない

管理型Hermesはsubmit/observe/requestStopを持つ。Dotsなどの購読型はwake→Hub再確認→claim→reportを使う。Dotsに実在未確認のsession作成/停止APIを仮定しない。能力はunknown/documented/verified/unsupportedと最終確認時刻を持ち、接続受入前はdisabledとする。[S02,S03,S09]

失敗した接続だけを無効にし、Hubの参照や別の受入済み経路まで停止しない。互換性の実証と料金プラン/画面の利用可否は[一次資料](sources.md)のG0で確認する。
