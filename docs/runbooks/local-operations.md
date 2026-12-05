# 起動・移行・rollback

## 通常運用

scripts/run.ps1のstartは原本を検証し、編集serverと閲覧専用serverを通常ユーザーprocessとして起動します。portが既に使われていたら二重起動しません。process ID、実scriptの絶対パス、正確な閲覧URLをruntime/processes.jsonへ保存し、ログをruntime/logsへ保存します。

stopは登録PIDだけを対象とし、実processがnode.exeでありcommand lineがこのrepositoryのscript絶対パスを含むことを確認します。PIDが再利用されていたら停止しません。既存サービス、他のnode、Tailscale serviceは対象外です。

```powershell
Set-Location 'D:\Xpotato-apps\xpotato-hub'
powershell -NoProfile -File scripts/run.ps1 start
powershell -NoProfile -File scripts/run.ps1 status
powershell -NoProfile -File scripts/run.ps1 stop
```

localhost編集はserver.mjs、直接IP閲覧はtailnet-view.mjsです。閲覧用はGET/HEADだけ、exact IP:port HostとOriginの制限を保持します。アクセス範囲は既存tailnet ACLです。OS serviceやscheduled taskは新設していません。

## 移行の記録

旧workspaceの原本・履歴・backup・ログをcopy-before-verifyでruntime/へコピーしました。runtime/migration-manifest.jsonにrevision、件数、履歴数、原本SHA-256、元workspaceの絶対パスを記録します。コードは個人原本に依存しない架空fixtureでテストします。

runtime/legacy-docとruntime/qaには旧操作記録が残ります。そこにある旧PIDや「待機中」という記述は過去のsnapshotです。現在のprocessはruntime/processes.jsonを参照してください。

## Rollback

1. このrepositoryのscripts/run.ps1 stopで移行後processだけを停止します。
2. 移行後に原本を更新した場合、現在のruntime/data/tasks.jsonとbackupsを追加保存します。旧workspaceへ戻す前に差分を確認し、古い原本で新しい履歴を消さないでください。
3. migration-manifest.jsonに記録した旧workspaceを開きます。旧原本は移行時の状態で残し、勝手に削除・上書きしていません。
4. 更新がなければ旧server.mjsと旧tailnet-view.mjsを元の設定で起動します。既存portが空いていることを先に確認します。
5. 原本のrevision・件数・履歴・SHA-256、localhost編集、同じ直接IP URLのreadonly応答、既存サービス維持を再検証します。

Gitに個人原本はないため、git checkoutだけでは個人データを復旧できません。復旧元はruntime/data/backupsか、保持した旧workspaceです。
