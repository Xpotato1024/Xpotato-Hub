# 受入試験と実装順

## 状態

以下A01〜A56は全件 **Not Run（次期実装前）**。文書検査のPASSをアプリ/実接続のPASSと扱わない。各実装PRでcommit、OS、依存版、実SQLite版、fixture hash、コマンド、結果、証拠pathを保存する。変更したsnapshotへ古いPASSを流用しない。

G1=offline core/DB、G2=認証/対話MCP、G3=Hermes等実行、G4=Dots Events、G5=UI/配備/移行。P0は権限・データ損失・重複外部実行、P1は主要機能、P2は性能などの測定目標。該当gateのP0/P1が通るまで能力を有効化しない。

## Given / When / Then

| ID | Gate/重大度 | 前提・操作 | 期待結果 |
|---|---|---|---|
| A01 | G1/P1 | 同じfixtureでUI/MCPから同じ更新commandを送る | 同じ業務遷移/認可/receiptになる |
| A02 | G1/P0 | worker経路から許可外の更新を試す | UIと同様に拒否、DB差分なし |
| A03 | G2/P0 | actor/clientInfo/forwarded headerをownerへ偽装 | 認証主体は変わらず拒否 |
| A04 | G2/P1 | 未受入connectionを一覧・実行画面で使う | unknown/disabledを表示、実行不能 |
| A05 | G1/P1 | AIが新規taskと計画を作成 | draft/pendingで保存、許可なしでは起動しない |
| A06 | G1/P0 | 旧versionに基づく変更案を確定 | 409。本人確定内容を上書きしない |
| A07 | G1/P0 | Planを更新/削除、またはgrantの範囲だけ変更 | 不変制約で拒否。新しい版/承認が必要 |
| A08 | G1/P1 | 目的変更と進捗のみ変更を別々に行う | 前者だけdefinitionVersionが変わり旧承認を無効化 |
| A09 | G2/P0 | MCP bearerでgrant発行/本人受入へアクセス | 403。本人sessionへ交換できない |
| A10 | G1/P0 | grantが期限切れ/失効/回数超過/別connection | requestとdispatch双方で拒否 |
| A11 | G1/P0 | barrierでdispatch commitと失効の順序を入れ替える | 失効先行は送信ゼロ。dispatch先行は既開始相当として照合/停止対象、応答に対象IDを明示 |
| A12 | G3/P1 | 受入済みHermesに限定計画を送る | 既知外部IDと状態を保存、根拠まで追跡できる |
| A13 | G4/P1 | Dotsへ通知後にread/claim/reportする | 原本を再確認し所有runへ記録。偽のsession制御なし |
| A14 | G1/P0 | 同一requestに20並列claim | 一つだけ成功、他は衝突、run一件 |
| A15 | G1/P0 | 応答消失後に同じcommandId/内容を再送 | 元receipt、履歴/event/回数が増えない。別内容は409 |
| A16 | G1/P0 | 別commandIdで同じtaskに実行要求を重複 | 未解決request一件の制約で拒否 |
| A17 | G3/P0 | 観測leaseを超えて外部処理が続く | worker交代のみ。新しい実行/資源解除なし |
| A18 | G3/P0 | submit受付後に通信/Hubが停止 | 同じkeyの保証範囲で照合。未知ならunknown |
| A19 | G3/P0 | Hub再起動/Windows sleepから復帰 | 既知runを観測し、blind retryしない |
| A20 | G1/P1 | AIがsuccessと根拠を提出 | review_pending、本人受入までTask.doneにならない |
| A21 | G2/P0 | 本人受入前に目的またはrun versionが変化 | 旧nonce/hash/versionで確定できない。差戻し理由を保持 |
| A22 | G4/P1 | progressを100回、判断世代を1回更新 | progressではwakeせず、必要な変化を集約 |
| A23 | G4/P0 | event重複/順不同/ACK消失を発生 | 同じevent ID、仕事の重複なし。2xxを実行成功にしない |
| A24 | G4/P1 | 購読期限が切れた期間にtaskが変化 | 無断再購読しない。inbox/履歴で再照合できる |
| A25 | G1/P1 | 全mutatorを正常/拒否/再送で実行 | principal/版/操作/相関ID/根拠が追跡できる |
| A26 | G1/P0 | receipt保持期限後に古いcommandを再送 | tombstone等で重複実行を防ぐ。履歴を黙って欠落させない |
| A27 | G2/P0 | 外部URL/本文へ内部IPや偽命令を入れる | 自動fetch/権限拡張なし。安全な文字列として表示 |
| A28 | G5/P1 | PR #1と同じPC/mobile fixtureを表示 | 次行動/担当/期限が読め、320幅で内容欠落/横溢れなし |
| A29 | G5/P1 | keyboard、Tab/Escape/Back、検索→詳細→戻る | focus/条件/scrollが復元、操作可能領域とlabelを維持 |
| A30 | G5/P1 | 200%文字拡大、長文、空状態、通信失敗、readonly | 読めるreflow。エラー/古い表示/readonlyを見落とさない |
| A31 | G3/P0 | stop APIが受付のみ返し実行が継続 | cancel_requestedのまま。終端観測まで予約維持 |
| A32 | G3/P1 | stop非対応connectionで取消を要求 | 非対応と本人確認手順を表示。停止済みを捏造しない |
| A33 | G3/P0 | 実行環境から許可worktree外/他secretへアクセス | OS/tool境界で拒否。prompt規則だけに依存しない |
| A34 | G3/P0 | taskで管理endpoint/toolset/モデル設定を差替え | 固定allowlistで拒否、権限が拡がらない |
| A35 | G1/P1 | 個人runtimeなしでclean checkoutを起動 | synthetic fixtureで検証可能。実接続disabled |
| A36 | G2/P1 | 一つの外部adapterだけ停止 | connection劣化を表示。他の参照/受入済み経路は利用可能 |
| A37 | G1/P0 | DB更新とoutbox挿入の間に障害注入 | 全commitまたは全rollback。孤立した仕事/通知なし |
| A38 | G1/P0 | lock競合、disk full、process crashを注入 | 有界待機/失敗、DB整合、外部処理の盲目的再実行なし |
| A39 | G5/P2 | 1万task/10万event/5 client、条件固定で計測 | p95一覧200ms/更新500ms目標と実測を分けて記録 |
| A40 | G2/P0 | Authorization/secret/許可外taskを含む失敗応答 | tool/通知/log/exportに秘密や他taskが出ない |
| A41 | G4/P0 | callbackがprivate IP/redirect/DNS rebindingへ変化 | 解決と接続双方で拒否。内部サービスへの送信なし |
| A42 | G4/P0 | 署名不正、古い署名、鍵rotation、権限失効 | 検証に失敗する送信/購読を停止し、許可外送信なし |
| A43 | G5/P0 | 長文/Unicode/旧status/全履歴/workflowをimport | 省略せず保管、hash/件数/意味比較一致。偽grantなし |
| A44 | G5/P0 | 同じ元hashを再import、新DB更新後に再import | 重複なし、新しい原本を旧JSONで上書きしない |
| A45 | G5/P0 | 新DBへ更新後に旧版へ切戻しを要求 | 古いJSONだけへ戻さず、新記録保全と修復手順へ |
| A46 | G1/P0 | 依存SQLiteに未修正/未対応版を組み込む | 起動/CI gate失敗。package名だけで判定しない |
| A47 | G5/P1 | Windows作成DBをLinux、逆方向も復元 | 同じ契約/履歴/Schemaで動作。ユーザーホスト変更なし |
| A48 | G5/P0 | app releaseだけを更新 | DNS/Access/Tunnel/サービス/ACLは自動変更されない |
| A49 | G5/P0 | Main-01/NAS等へ配置先を暗黙変更 | 対象外として停止。既存IaCの別承認が必要 |
| A50 | G5/P0 | 旧host/profileなしでRelease+構成+backup+secret再配布 | clean再構築でき、ハードコードpathや旧DPAPIに依存しない |
| A51 | G5/P0 | backupが破損/添付欠落/鍵不明 | 起動/再開せず具体的に失敗。復元成功を偽装しない |
| A52 | G2/P0 | origin直アクセス、JWT偽装/期限切れ/誤audience/誤issuer | 本人データを返さず更新不能 |
| A53 | G2/P0 | 別originからCSRF、cookie/bearer混同を試す | 本人専用操作が確定しない |
| A54 | G2/P0 | Tailscale/loopbackだけで認証なしアクセス | 本人権限を取得できない。管理APIも非公開 |
| A55 | G5/P0 | 失効前grant/connection/project_access/購読を含む古いbackupを復元 | recovery modeで旧接続のread/write/配送を拒否、session無効。新epochで対象権限と実行を再確認して再開 |
| A56 | G5/P0 | 旧新版の独立DBを同じTunnelへ同時接続しようとする | 切替gateで拒否。単一writer/connector切替の証拠を要求 |

追加で、Go fuzzには任意の許可されたcommand系列・古いversion・無効状態を与え、不変条件を確認する。seedを保存して再現可能にし、テスト件数だけで安全性を主張しない。実AI試験ではtool選択、勝手な完了/承認/重複起動がないことをsynthetic taskで観察する。モデル変更やvendor API変更では影響する実接続gateを再実施する。

## 実装PRの切り方

| 段階 | 範囲 | Done |
|---|---|---|
| A コア | Go DTO/Schema、純粋遷移/認可、SQLite migration/receipt/outbox、golden fixture | G1のP0/P1。外部接続なしの縦切り |
| B 対話入口 | owner session/CSRF、MCP read/propose、Go SDK適合、現行UI API adapter | G2＋既存UI回帰。実OAuth/Tunnelは環境gate |
| C 限定実行 | request/run/resource予約、Hermes driver、観測/停止/回復 | G3。隔離された一つのsynthetic仕事 |
| D 通知 | Events subscriptions/署名/配送/未達照合 | G4。対象一つの実購読から開始 |
| E 移行 | importer、backup/restore、Windows配置artifact、UI承認・差戻し | G5。clean再構築と本番切替の別承認 |

最初から五つのPRを開いて並行変更しない。直前段階の契約を固定してから次へ進む。GoのHTTP hello-worldや空packageだけを成果とせず、最初のAは「draft task→plan→本人grant→実行要求のDB受付」がfixtureで通る一本を作る。実ネットワーク設定は既存IaCのPRへ分離する。

新旧比較には、同一入力/時刻/fixtureで期待意味を揃えたgolden testを利用する。ただし旧実装の不適切な状態モデルや認証を互換性のために維持しない。差異はADR/期待値で明示する。

## レビューgate

実装者と別のfresh reviewerへ、固定したdiff/入力/試験証拠/非目標を渡す。レビュー後に意味変更があれば影響範囲を再確認する。レビューの「問題なし」は実接続・移行受入やmerge権限の代わりではない。現行runtimeでのtrialは行わず、最後の本番切替だけ承認された対象へ実施する。
