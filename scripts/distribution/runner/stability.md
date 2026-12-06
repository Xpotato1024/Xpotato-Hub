# Windows Runner の長時間安定性検証

Windows x64 の Node.js 26、PowerShell 7、既存の OpenSSL を使います。隔離した Hub を `127.0.0.1` の空きポートで起動し、使い捨ての証明書と SQLite 台帳を用意します。別プロセスで実際の Runner CLI の `watch` を動かし、固定の算術課題に対して `42` を返す SEA フィクスチャを起動します。Hub の開始受領と結果を毎回照合します。実データ、実ジョブ、クラウド、ベンダーモデルへの接続を使わず、フィクスチャから別の子プロセスは起動しません。

| 目的 | 実行する入口 |
| --- | --- |
| 通常の単発 `run` と配布 exe の動作確認 | [Git・算術スモーク](README.md) の `sea-native-smoke.mjs` |
| 長時間検証ツールの配線確認 | `qualify-stability.mjs smoke` で 3 件。メモリ増加の判定は保留。 |
| 同一 `watch` の長時間観測 | `qualify-stability.mjs soak` で 10 件のウォームアップと 120 件の本計測。結果返却後に採取し、次の割り当てまで 60 秒待つ。採取、起動、ポーリングの時間を加え、実行枠は約 3 時間を見込む。 |
| 再現性の確認 | 同じ版・Node・ホスト条件で別々の `soak` を順次実行。毎回新しい証跡ディレクトリと Runner プロセスを使い、判定を回ごとに比較する。 |

## 判定と適用範囲

- 本計測 120 件を時系列順に 40 件ずつに分け、各区間の Private Bytes の中央値を比較します。前半から中盤、中盤から後半で各 1 MiB 以上増え、前半から後半で 4 MiB 以上増えた場合は `sustained-growth-observed` です。このしきい値はこのフィクスチャで調査を開始するための値です。一時的なピーク、単発の段差、より緩やかな増加は別途 `progress.jsonl` の生サンプルで確認します。
- 各結果が Hub に記録された直後と Runner の停止後に、実行ごとに異なるフィクスチャ exe の名前と絶対パスで、所有するワーカーの残存を確認します。残存が見つかった回は `orphan-observed` です。採取時刻の重複、欠測、予定時間の大幅な短縮、所定の間隔から 35 秒を超える遅れ、Runner の異常終了、最後の残存確認の欠落は `incomplete` です。したがって、`complete: true` で `no-sustained-growth-observed` の回は、この負荷と観測範囲で増加と残存を検出しなかった証跡になります。
- `postWarmupJobP95Ms` は割り当てから Hub の結果照合までで、ポーリング待ちを含みます。同一条件の回を比較する補助指標です。50 MiB は待機計測導入時のコミット `b761883` に由来する 30 分正常待機時の Working Set p95 の比較目標です。元の `measure-idle` は平均 CPU 0.5% との複合判定を `baselineTarget.met` に従来どおり記録するため、目標超過は `false` のままです。
- リリース判断では、長時間の増加と残存、通常作業への影響を個別に確認します。50 MiB は履歴比較に使います。このフィクスチャの対象は Node で直接起動した CLI、Windows のプロセス計測と固定の算術経路です。配布 exe の常駐時の挙動、通信切断・再接続、実プロバイダーの子孫プロセス、通常作業への体感・応答時間の影響には別途証跡が必要です。ホスト影響を比較する場合は、同じ端末で Runner の実行有無を変え、同じ短い架空の作業を同じ条件で実行した所要時間を比較します。

終了コードは `0` が完了（スモーク、または長時間観測で所定の増加・残存を検出せず）、`2` が引数・実行・採取・中断による未完了、`3` が増加または残存の検出です。いずれも `result.json` の `mode`・`status`・`finish` と併せて読みます。

## 起動と回収

以下はリポジトリのルートを開いた Windows PowerShell 7 で実行します。`$EvidenceParent` はリポジトリ外に事前に確保した、短い絶対パスの専用ディレクトリです。各回のフォルダーはツールが新規に作成します。Node と PowerShell は Windows x64 版を使用します。

```powershell
$Node26 = (Get-Command node -ErrorAction Stop).Source
$Pwsh7 = (Get-Process -Id $PID).Path
$OpenSSL = 'C:\Program Files\Git\mingw64\bin\openssl.exe'
$EvidenceParent = 'C:\path\to\existing-runner-evidence'
$Entry = (Resolve-Path ./scripts/distribution/runner/qualify-stability.mjs).Path
$Run = Join-Path $EvidenceParent ('smoke-' + [guid]::NewGuid().ToString('N'))
& $Node26 $Entry smoke $OpenSSL $Pwsh7 $Run
$LASTEXITCODE
```

長時間検証をホスト上で開始し、起動元のコンソール出力に頼らず回収するには、専用の非表示プロセスで起動します。

```powershell
$Run = Join-Path $EvidenceParent ('soak-' + [guid]::NewGuid().ToString('N'))
$Process = Start-Process -FilePath $Node26 -WorkingDirectory $EvidenceParent -WindowStyle Hidden -PassThru `
    -ArgumentList @('"' + $Entry + '"', 'soak', '"' + $OpenSSL + '"', '"' + $Pwsh7 + '"', '"' + $Run + '"')
[pscustomobject]@{ QualificationPid = $Process.Id; ProcessStartUtc = $Process.StartTime.ToUniversalTime(); EvidenceDirectory = $Run }
```

起動 PID、起動 UTC、`$Run`、リポジトリの版を控えます。別の PowerShell 7 セッションから同じ `$Run` を指定して回収できます。

```powershell
$Result = Join-Path $Run 'result.json'
if (Test-Path -LiteralPath $Result) {
    Get-Content -LiteralPath $Result -Raw | ConvertFrom-Json -ErrorAction Stop
} else {
    Get-Content -LiteralPath (Join-Path $Run 'progress.jsonl') -Tail 5
}
```

`progress.jsonl` は開始とサンプルを随時フラッシュします。最終 JSON がない、または末尾の JSON が途中までしか書かれていない場合は、終了済みであれば未完了として扱います。別の回のサンプルを結合せず、新規ディレクトリで計測をやり直します。前景実行は Ctrl+C で停止を要求できます。失敗回の `fixture` は調査用に保持されます。再実行・削除の前に、起動時の PID と時刻、進捗を照合し、今回の Runner とフィクスチャのパスおよび残存 PID を確認します。該当プロセスが終了してから、今回の `fixture` だけを片付けます。証跡にローカルの PID とパスが含まれるため、共有時は確認してください。

## Node.js 26 の回帰テスト

```powershell
& $Node26 --test scripts/distribution/runner/stability-evidence.test.mjs
# $Scratch は現在のタスクに登録した空の短い専用パス。テスト用セッション内で設定する。
$env:TEMP = $Scratch
$env:TMP = $Scratch
$env:HUB_PILOT_TEST_ROOT = $Scratch
$env:HUB_PILOT_OPENSSL = $OpenSSL
& $Node26 --test apps/local-runner/*.test.mjs scripts/distribution/runner/*.test.mjs
& $Node26 --test
```
