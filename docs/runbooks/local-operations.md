# ローカル Hub の運用

## 初回の準備

個人ファイルなしで画面を試す場合は、Node.js 24 で [プロジェクト概要デモ](../../project-overview/README.md) を起動します。

ローカル Hub を起動する場合は、Windows の PowerShell で `node.exe` を実行できるようにします。新規クローンには個人原本と実環境の設定は含まれません。次の前提がそろってから起動します。

- `runtime/data/tasks.json` に本人が管理する既存の原本が利用できる状態にします。原本の配置・更新は本人が明示的に判断し、[タスクの更新手順](task-updates.md)に従います。
- `runtime/config/tailnet-view.json` に、運用担当者が確認した実環境の設定を用意します。[設定例](../../config/tailnet-view.example.json)は項目の確認に使います。`listenIP` は対象端末に割り当て済みで利用が承認された Tailscale IPv4、`listenPort` は承認済みの閲覧用ポート、`backendPort` は編集サーバーの `4317` です。`4319` は閲覧ポートの例です。
- 編集用の `4317` と設定した閲覧用ポートが空いていることを確認します。実環境の設定や閲覧経路の承認がそろっていない場合は、運用担当者に確認します。

現行の `scripts/run.ps1` は操作を分岐する前に `runtime/config/tailnet-view.json` を読み込み、JSON として解析します。`start`、`status`、`stop` のすべてにこのファイルが必要です。

## 検証と起動

チェックアウトのルートから実行します。`start` も原本を検証し、失敗した場合や対象ポートが使用中の場合は起動を中止します。

```powershell
node scripts/data.mjs validate
powershell -NoProfile -File scripts/run.ps1 start
```

起動処理は編集用の `server.mjs` と閲覧用の `tailnet-view.mjs` を通常ユーザーのプロセスとして開始します。PID、スクリプトの絶対パス、ポート、閲覧 URL は `runtime/processes.json`、標準出力と標準エラーは `runtime/logs/` に記録します。

ローカルの入口は `http://localhost:4317/` です。閲覧の入口は設定済みの Tailscale IPv4 と閲覧用ポートで、GET と HEAD のみを受け付け、Host の IP・ポートと Origin を制限します。アクセス範囲は既存の tailnet ACL に従います。アプリでの本人アカウント照合はありません。LAN や全インターフェースへのバインド、ACL・ファイアウォールの変更、サービスの永続化には個別の承認が必要です。この手順では既存の入口を使い、端末の再起動後は手動で起動します。

### プロジェクト概要と閲覧入口

ローカルと Tailnet 閲覧の `/` は、どちらも `/project/` にリダイレクトします。両方の入口で `GET /project/ui-source.json` からタスク名・ID・所属・保存済みの状態を読み取ります。Tailnet はこの完全一致パスと既存の `/api/tasks` を GET・HEAD で中継します。両パスでクエリ付き URL は 404 を返し、管理とローカルの GitHub レビュー API は localhost に限定します。単体デモは専用の架空データを使います。原本の編集は [既存の更新手順](task-updates.md)、端末・作業管理は localhost の `/management` を使います。運用担当者は iPhone でも既存の承認済み閲覧 URL から概要を開けます。

- ルーティングはチェックアウトのルートで `node --test test/tailnet-view.test.mjs project-overview/server.test.mjs` を実行して確認します。
- 画面の回帰確認は `node project-overview/server.mjs` を起動し、ブラウザーで `http://127.0.0.1:4173/navigation-check.html` を開きます。幅 320・390・960 CSS px などで文字サイズ 100% と 200% を計測します。320 CSS px と、390 CSS px の 200% では画面選択と「移動」を使います。390 CSS px の 100% と 960 CSS px では等幅の4タブが一行に収まります。設定メニューの寸法とフォーカス、JavaScript 無効時の非表示、画面移動後のブラウザーの「戻る」、固定ナビ、横はみ出し、HUB-025 の分岐図を検査し、PASS/FAIL を表示します。
- Hub の `/project/` でプロジェクト選択の隣にある三本線を開きます。「端末・接続」は同じ接続先の `/management` が HEAD に成功したときに開けます。単体デモや通常の Tailnet 閲覧入口では「利用不可」と表示されます。Tab で「設定メニュー」に移動し、Enter で開くと「閉じる」にフォーカスします。Tab と Shift+Tab で背景の操作項目に移らず、Esc で閉じると三本線にフォーカスが戻ることを確認します。横に背景が見える幅では、背景を押しても閉じられます。
- localhost の Hub では `/project/?view=overview` を開き、登録済みのタスクを選んで詳細の台帳状態を確認します。HUB-025 の依存線、倍率、横移動の確認は架空データを使う単体サーバーで行います。本文をスクロールしてからナビを操作し、現在地とフォーカスが見えることを確認します。

## 稼働確認と停止

localhost のヘッダーにある「端末・作業管理」では、明示的に設定した Runner 実証台帳のコピーを閲覧できます。[端末・作業管理](runner-management.md)

```powershell
powershell -NoProfile -File scripts/run.ps1 status
```

`status` は保存済みの起動情報を表示します。停止後も記録は残ります。稼働を確認するには、記録した PID とスクリプトの絶対パスを Windows のプロセス情報と照合し、対象ポートの待ち受け PID が一致することを確認します。続けて同じ端末からローカル URL を開き、許可された tailnet 端末から記録済みの閲覧 URL を開きます。どちらも表示の確認までとし、原本を更新する必要はありません。応答しない場合は `runtime/logs/` の該当ロールのログを確認します。

```powershell
powershell -NoProfile -File scripts/run.ps1 stop
```

`stop` は記録済みの PID を対象に、`node.exe` とコマンドライン上のスクリプトパスを照合します。所有者の照合に失敗すると停止処理を中断します。停止後は、対象プロセスと待ち受けが終了したことを確認します。設定ファイルや起動記録が欠けている場合は、運用担当者と記録を確認してください。

## ローカル stdio エージェントの再接続

実行操作が有効な stdio セッションに同じ設定済みエージェントで再接続したら、対象タスクの `hub_task_get` を呼び、最新の `revision` と `ownRun` を確認します。`ownRun` の項目は `runId`、`fence`、`leaseUntil` の3つです。設定で許可されたタスクについて、本人の実行承認とエージェント種別の許可が有効で、同じエージェントが所有する最新の run が `local-future` で有効なリースを持ち、結果提出も回復確認も済んでいない場合に表示されます。

進捗や結果を送るときは、取得した `revision`、`runId`、`fence` と新しい `commandId` を使って明示的に送信します。リースや `revision` は変わるため、送信が拒否された場合は `hub_task_get` で状態を確認し直してください。`ownRun` が表示されない場合は、状態と承認を本人に確認してください。再接続や読み取りによる自動承認、再開、claim、リース更新はありません。

## 検証端末 Windows での Dot 委譲

Dot は親プロセス経由でネイティブ Codex を起動し、登録済みのデスクトップランタイムを継承する。既定の子 `exec` 経路ではパッケージ ID が付与されない。

1. 検証端末の同一 Windows アカウントで、公式のワークスペースサンドボックス事前確認を実行し、`MXC_OK` の出力を確認する。検証端末では実行に成功した。 [Windows サンドボックス公式ドキュメント](https://learn.chatgpt.com/docs/windows/windows-sandbox)

   ```powershell
   codex -c windows.sandbox=mxc sandbox --include-managed-config --permission-profile :workspace -- cmd.exe /d /c echo MXC_OK
   ```

2. 委譲時は `codex -a never exec -s workspace-write -c 'windows.sandbox="mxc"' --json ...` で、その呼び出しに限って MXC を指定する。同じ 検証端末の同じ一時フィクスチャで、編集前のテストが失敗し、実際のエージェントのシェルによるコード編集後に、テスト自体が未変更のまま同じテストが通過した。システム設定とユーザー設定は変更せず、権限昇格や保護の緩和も行わない。
3. 引き継ぎを完了する条件は、実際のシェルコマンドの実行記録を確認し、編集前後のテスト結果とテスト自体が未変更であることを検証できた場合とする。プロセスの終了コードだけでは完了と判定しない。MXC が利用できない場合はその経路での委譲を中止し、権限付与済みで事前検証済みのランナーを使用する。保護を弱める設定への切り替えは禁止する。ネイティブ Windows の検証端末2台で、MXCを明示した最小の編集・テストを確認した。既定の経路を修復したわけではなく、WSL上のCodexは未検証。

## 復旧と切り戻し

新規セットアップの中止時は、この手順で起動したプロセスを停止し、個人原本とバックアップを保持します。原本を復旧する場合は、`runtime/data/backups` など本人が保持した復旧元を確認します。Git には個人原本が含まれていません。

実際に旧環境から移行した場合は、移行後の更新を保全したうえで [移行時の切り戻し手順](../history/local-migration.md#移行時の切り戻し) を参照します。

## 承認済みの Tailnet HTTPS 入口でタスク詳細を閲覧する

Tailscale IPv4 の閲覧専用入口は変更しません。既存の非公開 Serve HTTPS 入口で本人に台帳の次の作業を表示する場合だけ、Serve の転送先を loopback の専用プロキシにします。既存の Hub と同じ原本を読み取り、別の原本や Hub を起動しません。Funnel や LAN 向け公開には使いません。

プロキシは、確認済みの Tailscale ログインと Serve が設定したログインが完全に一致した場合のみ、既存タスク一件の詳細に必要な範囲（ID、状態、担当、次の作業、版）を読み取ります。メモや外部リンクなどの原本の他の項目は中継しません。この入口に更新・起票・履歴API・端末管理・実行・レビューAPIを公開しません。

通常のタスク詳細には記録済みの状態・依存関係・次の作業を表示し、手動編集欄は出しません。手動編集は保守時のみ、ローカル HTTP の対象タスクの詳細 URL に `&maintenance=1` を補って開きます。Tailnet HTTPS ではこの指定をしても手動編集欄は出ず、更新要求も中継されません。

起動は [専用プロキシ](../../apps/local-hub/tailnet-task-edit-proxy.mjs) に、運用担当者だけが変更できるローカル JSON の絶対パスを渡します。設定項目は Serve の正確な HTTPS オリジン `publicOrigin`、専用の loopback ポート `listenPort`、既存 Hub の loopback ポート `backendPort`、完全一致のログイン `ownerLogin` です。実際のドメイン、ログイン、設定ファイルは Git に追加しません。

切替前に、架空原本で本人が次の作業を読めること、本人以外の詳細読み取りやすべての更新要求が原本に届かないことを確認します。切り戻しは従来の閲覧用プロキシに切り替えます。原本は変更しません。


## 通常画面に出すプロジェクト

既存台帳を保持したまま通常画面から旧いプロジェクトを外すには、Hub を起動する環境の `HUB_VISIBLE_PROJECT_IDS` に、台帳の正規プロジェクト ID をカンマで区切って設定します。ID は `/project/ui-source.json` の `catalog.projects[].id` で確認できます。再起動後は通常の一覧・絞り込み・検索・タスク詳細・履歴の対象がこの範囲にそろいます。別の台帳は作りません。古い詳細 URL は通常画面では開けませんが、保守用の台帳は変更されません。

設定を外すと従来どおり全プロジェクトを表示します。空文字は表示対象なしです。不正な ID や重複は起動時に拒否します。復元する場合は起動設定のみ戻してください。Tailnet の既存閲覧専用入口の URL とプロキシ設定はそのままです。
