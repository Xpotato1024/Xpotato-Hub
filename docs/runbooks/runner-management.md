# 端末・作業管理

localhost 版 Hub の概要で設定メニューを開き、「端末・作業管理」を選びます。管理画面の設定メニューから「概要」で概要に戻れます。管理画面は `/management` にあり、Tailnet 閲覧入口からは利用できません。

Runner の定期割り当てを登録・停止する場合は、[定期実行の管理](local-runner-schedule.md#localhost-の管理画面)を参照してください。

## 実証台帳を表示する

初期状態では「実証台帳は未設定です」と表示します。表示する場合は、Runner 実証 Hub と管理 CLI が書き込みを停止した時点の SQLite ファイルを、信頼済み OS ユーザーの管理下にコピーします。コピーはローカルの Git 管理外に保存します。16 MiB 以下の単体 SQLite ファイルを使い、WAL 形式や `-wal`、`-shm`、`-journal` が付随する台帳は指定しません。表示中のコピーは書き換えず、別のコピーを選ぶときは Hub の起動時に指定し直します。

既存の Hub を起動する PowerShell セッションで次のように設定し、通常の手順で起動します。Node 版と Windows 配布版で同じ環境変数を使います。

```powershell
$env:HUB_RUNNER_PILOT_SNAPSHOT = 'C:\path\outside-repo\runner-pilot-snapshot.sqlite'
```

解除するときは起動用シェルで `Remove-Item Env:HUB_RUNNER_PILOT_SNAPSHOT` を実行し、次回の Hub 起動に反映します。「読み取れません」と表示された場合は、絶対パス、読み取り権限、ファイル形式、Runner 実証のスキーマを手元で確認します。

## 表示の読み方

- カードには OS、CPU・RAM・ワークスペースストレージ・GPU の保存計測値、絞り込み後の作業記録の件数が並びます。「端末仕様と作業記録」を開くと、設定した仕様と取得した台帳記録を確認できます。「再読込」後も同じ端末の展開状態を引き継ぎます。
- 「承認待ち」「承認済み」「失効済み」は保存時点の Runner 登録状態です。「表示設定のみ」の端末の作業記録は未確認です。開始記録がある場合も、現在の稼働状態は未確認です。端末ごとの最終作業記録は、絞り込みにかかわらず台帳にある開始・完了時刻から求めます。
- 漏斗ボタンで、管理台帳のプロジェクト、端末名、登録区分、作業記録区分を選びます。端末は ID 順に先頭 30 台が対象です。作業は台帳プロジェクトで絞り、未完了を優先して端末ごとに先頭 6 件を取得してから、作業記録区分を適用します。
- `0%` は計測値です。「未計測」は使用率を表示できる保存計測がない状態です。「搭載なし」は GPU を明示的に空の一覧で設定した場合に表示します。計測時刻から 24 時間以上経った値にはその旨を表示します。

## 端末の表示設定を編集する

信頼済み OS ユーザーが管理する Git 管理外の場所に、UTF-8 の JSON ファイルを保存します。Windows では、例えば自分で用意した `%LOCALAPPDATA%\Xpotato-Hub\devices.json` を使えます。ファイルは 128 KiB 以下、端末は最大 30 台です。OS や機器の実際の値が分かる項目だけを設定してください。ブラウザーの管理画面は閲覧専用です。

次回起動時に `--device-profiles` でファイルの絶対パスを指定します。ファイルの内容を編集した後は管理画面の「再読込」で反映します。ファイルの指定を外す場合は、引数を外して起動します。

```powershell
$deviceProfiles = Join-Path $env:LOCALAPPDATA 'Xpotato-Hub\devices.json'
node server.mjs --device-profiles $deviceProfiles
# Windows 配布版では通常の --data の指定に続けて追加
& $hubExecutable --data $hubData --device-profiles $deviceProfiles
```

次は架空の設定例です。`id` が既存の Runner 名と一致すると同じカードに統合されます。設定にだけある ID は表示専用の端末として登録状態と作業記録を未確認のまま表示します。クラウド端末を表示する場合も、その実在を確認してから明示的に追加します。

```json
{
  "version": 1,
  "devices": [
    {
      "id": "example-node",
      "kind": "desktop",
      "label": "検証端末",
      "os": "Windows 11 Pro",
      "cpuModel": "Example CPU",
      "logicalCores": 16,
      "allocatedLogicalCores": 8,
      "memoryCapacityBytes": 34359738368,
      "memoryQuotaBytes": 17179869184,
      "workspaceStorageLimitBytes": 107374182400,
      "gpus": [
        { "name": "Example GPU A", "capacityBytes": 8589934592 },
        { "name": "Example GPU B", "capacityBytes": 17179869184 }
      ]
    }
  ]
}
```

| キー | 入力 |
| --- | --- |
| `version`、`devices` | 必須。形式バージョンは `1`、端末は配列。 |
| `id`、`kind` | 端末ごとに必須。ID は英小文字・数字で始まる英小文字・数字・ハイフンの 1〜64 文字で重複不可。種別は `cloud`、`desktop`、`laptop`、`server` のいずれかで、カードの SVG が切り替わります。 |
| `label`、`os`、`cpuModel` | 任意。数字または文字で始まる 96 文字以内の表示用テキスト。ローカルパス・URL・資格情報は入力しないでください。表示名の省略時は ID を使用します。 |
| `logicalCores`、`allocatedLogicalCores` | 任意。利用可能数と割当数はそれぞれ 1〜65,536 の整数。両方ある場合、割当数は利用可能数以下。 |
| `memoryCapacityBytes`、`memoryQuotaBytes`、`workspaceStorageLimitBytes` | 任意。0 以上の安全な整数をバイト単位で指定。RAM の容量と割当を両方設定する場合、割当は容量以下。ストレージには、[Runner 設定の `workspaceRoot`](../../apps/local-runner/README.md#3-各-runner-を登録して承認する) 配下の作業フォルダーに対応する容量枠を指定します。Hub はこの値を表示にのみ使用し、容量を制限しません。 |
| `gpus` | 任意、最大 8 件。各 GPU に表示用の `name` が必須で、`capacityBytes` は任意。GPU の構成が不明なら省略し、GPU がないと確認済みなら空配列を指定します。 |
| `measurement` | 任意。下記の保存計測。 |

保存計測がある場合に限り、対象端末の `measurement` に次のキーを入力できます。Hub はこのファイルを再読込し、実行中の端末へ計測要求を送る機能はありません。CPU・RAM・ストレージ・GPU の自動収集は今後の対応です。

- `measuredAt` は必須です。計測時刻を Unix 時刻のミリ秒で入力します。未来の時刻は受け付けません。
- `cpuPercent`、`memoryPercent` は同じ時点の 0〜100 の数値です。CPU と RAM は対象端末の利用率を指定します。
- `workspaceUsedBytes` は設定した容量枠と同じワークスペース範囲の使用量です。枠が正の値なら、使用量を枠で割った割合を表示します。枠を超えた場合は割合が 100% を超え、バーは最大まで塗られます。算術ジョブの開始に必要な空き容量は [Runner 端末の設定](../../apps/local-runner/README.md#作業領域と容量を確認する) で指定します。
- `gpuPercents` の順序と件数は `gpus` と同じです。値は 0〜100 または未計測を示す `null` で、1 件以上の計測値が必要です。全 GPU の計測値がある場合、折りたたんだカードの GPU バーはその最大値を示します。
- 時刻に加えて 1 項目以上の計測値が必要です。計測していない項目は省略します。

許可外のキー、重複 ID、不正値がある場合は設定ファイル全体を読み飛ばし、画面に「端末設定を読み取れません」と表示します。利用可能な台帳は引き続き表示されます。逆に、台帳を読み取れない場合でも、有効な表示設定の端末を表示できます。

### 対象端末から表示設定を取り込む

対象端末で `node scripts/export-device-profile.mjs ws-01 desktop` を実行します。第 1 引数には登録済みの Runner ID を指定します。たとえば OS のホスト名が `WS-01` の場合も、登録済み ID が `ws-01` ならそのまま指定します。ホスト名は大文字・小文字を保ったまま表示名 `label` に入り、空・不明・不正な場合は省略されます。表示名を編集しても、台帳との照合には `id` が使われます。

標準出力の JSON を確認し、Hub を動かす端末の Git 管理外に UTF-8 の設定ファイルとして保存します。既存の設定がある場合は、出力の `devices` にある 1 件を既存ファイルの `devices` に追加します。同じ ID がある場合は、その項目に必要な値だけを反映します。保存したファイルは上記の `--device-profiles` で指定します。すでに指定済みのファイルに取り込んだ場合は、管理画面の「再読込」で反映できます。

この出力は実行時点の端末情報を記録した設定の下書きであり、稼働中のエージェントからのライブ報告ではありません。実行環境で取得できた OS、同一モデル名の CPU、RAM 容量が含まれます。仮想環境内で実行した場合は、その環境から見える値を確認してください。論理コアの利用可能数・割当、ストレージ枠、GPU、使用率は、情報源を確認して必要な項目を追記します。

## ブラウザーでの回帰確認

登録済みの一時ルートと Edge または互換 Chromium の絶対パスを指定し、リポジトリのルートから実行します。専用ブラウザープロファイル、架空の SQLite 台帳と保存計測を一時ルート配下に作ります。通常の管理画面で作業記録、値あり・未計測のゲージと再読込を確認します。出力の確認後は一時ルートを片付けます。

```powershell
node scripts/qa-hub-header.mjs $browserPath $tempRoot
node scripts/qa-device-cards.mjs $browserPath $tempRoot
```

[後続のバックエンド段階](../decisions/ADR-0112-local-runner-management.md#後続の段階)
