# ローカル Hub の運用

## 初回の準備

個人ファイルなしで画面を試す場合は、Node.js 24 で [プロジェクト概要デモ](../../project-overview/README.md) を起動します。

以下の起動・停止は Windows PowerShell でチェックアウトからソース版 Hub と閲覧サーバーを起動する手順です。`node.exe` を実行できるようにします。新規クローンには個人原本と実環境の設定は含まれません。次の前提がそろってから起動します。

- `runtime/data/tasks.json` に本人が管理する既存の原本が利用できる状態にします。原本の配置・更新は本人が明示的に判断し、[タスクの更新手順](task-updates.md)に従います。
- `runtime/config/tailnet-view.json` に、運用担当者が確認した実環境の設定を用意します。[設定例](../../config/tailnet-view.example.json)は項目の確認に使います。`listenIP` は対象端末に割り当て済みで利用が承認された Tailscale IPv4、`listenPort` は承認済みの閲覧用ポート、`backendPort` は編集サーバーの `4317` です。`4319` は閲覧ポートの例です。
- 編集用の `4317` と設定した閲覧用ポートが空いていることを確認します。実環境の設定や閲覧経路の承認がそろっていない場合は、運用担当者に確認します。

現行の `scripts/run.ps1` は操作を分岐する前に `runtime/config/tailnet-view.json` を読み込み、JSON として解析します。`start`、`status`、`stop` のすべてにこのファイルが必要です。

Windows x64 の単体実行ファイルを使う場合は `--data` に Hub JSON の絶対パスを指定します。通常の Windows セットアップで作成されるスタートメニューのショートカットは `%LOCALAPPDATA%\Xpotato\data\hub\tasks.json` を指定して起動します。起動前に、操作対象の原本と起動方法を確認してください。[単体実行ファイル](../../scripts/distribution/README.md)・[Windows セットアップと同意](../../scripts/distribution/windows/README.md#インストールと起動)

## 検証と起動

チェックアウトのルートから実行します。`start` も原本を検証し、失敗した場合や対象ポートが使用中の場合は起動を中止します。

```powershell
node scripts/data.mjs validate
powershell -NoProfile -File scripts/run.ps1 start
```

起動処理は編集用の `server.mjs` と閲覧用の `tailnet-view.mjs` を通常ユーザーのプロセスとして開始します。PID、スクリプトの絶対パス、ポート、閲覧 URL は `runtime/processes.json`、標準出力と標準エラーは `runtime/logs/` に記録します。

ローカルの入口は `http://localhost:4317/` です。閲覧の入口は設定済みの Tailscale IPv4 と閲覧用ポートで、GET と HEAD のみを受け付け、Host の IP・ポートと Origin を制限します。アクセス範囲は既存の tailnet ACL に従います。アプリでの本人アカウント照合はありません。LAN や全インターフェースへのバインド、ACL・ファイアウォールの変更、サービスの永続化には個別の承認が必要です。この手順では既存の入口を使い、端末の再起動後は手動で起動します。

### プロジェクト概要と閲覧入口

ローカルと Tailnet 閲覧の `/` は、どちらも `/project/` にリダイレクトします。組み込み概要は `GET /project/ui-source.json` で原本のタスク ID・タイトル・所属プロジェクト・保存済みの業務状態を読み、検索と詳細に表示します。進捗に表示するのは保存済みの業務状態で、Runner の稼働や PR・CI は概要の一覧に未連携です。原本の編集は [タスクの更新手順](task-updates.md) を使います。

Tailnet はこの完全一致パスと既存の `/api/tasks` を GET・HEAD で中継し、両パスでクエリ付き URL を拒否します。既存 ACL は両方に適用されます。概要用の応答は原本のメモや外部 URL を省きますが、閲覧範囲を確認するときは `/api/tasks` の応答も確認してください。端末・作業管理と GitHub のローカルレビューは localhost 限定です。スマホの閲覧は既存の承認済み閲覧 URL を使います。プロバイダー認証は独立した試用段階です。[概要のデータ範囲](../../project-overview/README.md#データの取得先)・[モバイル認証の試用範囲](../roadmap.md#runner-の初回準備とモバイル認証)

以下は回帰確認の手順です。単体デモの画面確認には架空データを使います。

- ルーティングはチェックアウトのルートで `node --test test/tailnet-view.test.mjs project-overview/server.test.mjs` を実行して確認します。
- 画面の回帰確認は `node project-overview/server.mjs` を起動し、ブラウザーで `http://127.0.0.1:4173/navigation-check.html` を開きます。幅 320・390・960 CSS px などで文字サイズ 100% と 200% を計測します。320 CSS px と、390 CSS px の 200% では画面選択と「移動」を使います。390 CSS px の 100% と 960 CSS px では等幅の4タブが一行に収まります。設定メニューの寸法とフォーカス、JavaScript 無効時の非表示、画面移動後のブラウザーの「戻る」、固定ナビ、横はみ出し、HUB-025 の分岐図を検査し、PASS/FAIL を表示します。
- Hub の `/project/` でプロジェクト選択の隣にある三本線を開きます。「端末・作業管理」は同じ接続先の `/management` が HEAD に成功したときに開けます。単体デモや通常の Tailnet 閲覧入口では「利用不可」と表示されます。Tab で「設定メニュー」に移動し、Enter で開くと「閉じる」にフォーカスします。Tab と Shift+Tab で背景の操作項目に移らず、Esc で閉じると三本線にフォーカスが戻ることを確認します。横に背景が見える幅では、背景を押しても閉じられます。
- localhost の Hub では `/project/?view=overview` を開き、登録済みのタスクを選んで詳細の台帳状態を確認します。HUB-025 の依存線、倍率、横移動の確認は架空データを使う単体サーバーで行います。本文をスクロールしてからナビを操作し、現在地とフォーカスが見えることを確認します。

### GitHub のローカルレビュー

実 PR の確認は、運用担当者が 1 リポジトリ限定の読み取り専用 GitHub App と、対象タスクの正式な PR URL を設定し、localhost の Hub から開きます。取得した CI 観測結果と上限内の変更ファイル・差分を確認できます。チェック 0 件、取得不能、取得できた結果を区別し、現在の head の必須 CI やマージ可否は GitHub 側で別途確認します。Hub から GitHub へのレビュー送信・マージは未実装です。[ソース版の設定と差分の取得範囲](../../project-overview/github-live-review.md#hub-に組み込まれたローカルレビュー)

同じリポジトリ限定の読み取りは明示設定した Windows x64 の Hub 実行ファイルでも利用できます。登録 Runner による固定修正には別途設定と明示送出が必要です。実 PR を Windows 実行ファイルから読み取った過去の記録と、登録 Runner の固定修正を合成データで通した試験があります。実 GitHub App・配布版・実 Runner・実モデルを同じ試行で通す受入は未確認です。[Windows 版のレビュー設定](../../scripts/distribution/README.md#windows-版で使えるレビュー機能)・[登録 Runner の合成検証](../../scripts/distribution/runner/README.md)・[実 PR の読み取り記録](../roadmap.md#既存のローカル検証)

## 稼働確認と停止

localhost の「端末・作業管理」では、明示的に設定した Runner 実証台帳のコピーや、端末表示用の設定値を閲覧できます。定期実行を編集する場合は、別途明示設定した定期実行台帳を使います。[端末・作業管理](runner-management.md)・[定期実行の管理](local-runner-schedule.md#localhost-の管理画面)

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
