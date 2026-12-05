# Windows x64 ユーザー単位セットアップ

署名なしの単体インストーラーです。Node.js の別途インストールは不要です。配布対象はローカルのタスクデスクと、ローカル stdio MCP です。既定は読み取り専用で、明示設定により本人許可済みのタスクの引き受け・進捗・結果提出を台帳へ記録できます。GitHub のライブレビュー画面や MCP クライアントの設定は同梱しません。

## ビルド

Inno Setup 6.7.4 を事前に用意し、通常ユーザーの PowerShell で実行します。`$hubExe` には #50 ベースでビルド・検証済みの Windows x64 実行ファイルを、`$nodeLicense` にはその SEA ビルドに使った公式 Node.js Windows x64 配布物の `LICENSE` を指定します。`$buildDir` はチェックアウト外の既存ディレクトリです。入力と出力には展開先を把握している実ディレクトリを使い、ジャンクションやシンボリックリンク経由のパスは避けます。次の例の絶対パスは手元の環境に合わせて置き換えます。

```powershell
$iscc = 'C:\Program Files (x86)\Inno Setup 6\ISCC.exe'
$repo = 'C:\src\xpotato-hub'
$hubExe = 'C:\local-builds\hub\xpotato-hub.exe'
$nodeLicense = 'C:\verified-tools\node-v26-win-x64\LICENSE'
$buildDir = 'C:\local-builds\hub-installer'

$compiler = (Get-Item -LiteralPath $iscc -ErrorAction Stop).VersionInfo
if ($compiler.FileMajorPart -ne 6 -or $compiler.FileMinorPart -ne 7 -or $compiler.FileBuildPart -ne 4) {
    throw 'Inno Setup 6.7.4 is required.'
}
$repo = (Get-Item -LiteralPath $repo -ErrorAction Stop).FullName
$hubExe = (Get-Item -LiteralPath $hubExe -ErrorAction Stop).FullName
$nodeLicense = (Get-Item -LiteralPath $nodeLicense -ErrorAction Stop).FullName
$buildDir = (Get-Item -LiteralPath $buildDir -ErrorAction Stop).FullName.TrimEnd('\')
if (-not (Test-Path -LiteralPath $buildDir -PathType Container) -or
    $buildDir.Equals($repo, [StringComparison]::OrdinalIgnoreCase) -or
    $buildDir.StartsWith($repo + '\', [StringComparison]::OrdinalIgnoreCase)) {
    throw 'Use an existing output directory outside the checkout.'
}

$dadsLicense = Join-Path $repo 'third_party\dads\LICENSE'
$dadsSource = Get-Content -LiteralPath (Join-Path $repo 'third_party\dads\SOURCE.json') -Raw | ConvertFrom-Json
if ((Get-FileHash -LiteralPath $dadsLicense -Algorithm SHA256).Hash -ne $dadsSource.sourceSHA256.license) {
    throw 'The DADS LICENSE does not match SOURCE.json.'
}

$iss = Join-Path $repo 'scripts\distribution\windows\hub.iss'
$defines = @(
    "/DHubExePath=$hubExe"
    "/DNodeLicensePath=$nodeLicense"
    "/DHubOutputDir=$buildDir"
)
& $iscc @defines $iss
if ($LASTEXITCODE -ne 0) { throw "ISCC exited with code $LASTEXITCODE." }
```

出力は `$buildDir\xpotato-hub-setup-x64.exe` です。配布前に Hub の `LICENSE` の著作権表示、Node.js のビルドに対応するライセンス全文、DADS の `LICENSE` と `SOURCE.json` がそれぞれ収録されていることを確認します。

## インストールと起動

通常ユーザーでセットアップを実行すると、`%LOCALAPPDATA%\Xpotato\hub` にインストールされます。スタートメニューの **Xpotato Hub** から手動で起動し、`http://127.0.0.1:4317` を開きます。ショートカットは `--data` と `--port 4317` を指定します。MCP を利用する場合は、クライアント側でインストール済みの実行ファイル、データの絶対パス、許可するタスク ID を設定します。引数は [ローカル実行ファイルの説明](../README.md) を参照してください。

初回のセットアップでは、`%LOCALAPPDATA%\Xpotato\data\hub\tasks.json` が見つからない場合に限り、ディレクトリを作成して `init --data` を実行します。既存のファイルはそのまま使います。初期化に失敗した場合、通常実行ではエラーが表示され、セットアップは終了コード `10` を返します。実行ファイルがインストール済みでも、エラーの原因を解消してセットアップを再実行できます。サイレント実行時の詳細は `/LOG` で指定したログを参照します。

アンインストールは Windows の「インストールされているアプリ」から行います。Hub のインストールファイルとショートカットが削除され、データと `%LOCALAPPDATA%\Xpotato` は残ります。PATH、自動起動、サービス、ファイアウォールの設定は行いません。

## パイロット版のビルドと確認

上のビルドと同じ PowerShell セッションで実行します。`$pilotRoot` には検証専用の絶対パスを指定します。通常版のデータ、既存の作業データ、どちらのインストール先にも重ならない、別名で参照されていない専用ディレクトリを使います。初回作成を確認する場合は、まだ存在しないディレクトリを指定します。

```powershell
$pilotRoot = [IO.Path]::GetFullPath('C:\local-builds\hub-installer\pilot-data')
& $iscc @defines "/DPilotDataRoot=$pilotRoot" $iss
if ($LASTEXITCODE -ne 0) { throw "ISCC exited with code $LASTEXITCODE." }

$pilotSetup = Join-Path $buildDir 'xpotato-hub-pilot-setup-x64.exe'
$setupLog = Join-Path $buildDir 'pilot-setup.log'
$setup = Start-Process -FilePath $pilotSetup -ArgumentList @(
    '/VERYSILENT', '/SUPPRESSMSGBOXES', '/NORESTART', ('/LOG="' + $setupLog + '"')
) -Wait -PassThru -WindowStyle Hidden
if ($setup.ExitCode -ne 0) { throw "Pilot setup exited with code $($setup.ExitCode). See $setupLog." }
```

パイロット版は `%LOCALAPPDATA%\Xpotato\hub-pilot` を使います。AppId とプログラムグループ名は通常版と別です。ショートカットは作成せず、Windows に登録する項目はパイロット版自身のアンインストール項目だけです。サイレントモードで実行します。データパスはコンパイル時に固定され、セットアップ対象ユーザーが書き込める必要があります。このため、パイロット版はその検証環境でのみ使います。

初回は `$pilotRoot\tasks.json` が生成されることを確認します。ファイルの SHA-256 と更新時刻を記録し、再インストール後とアンインストール後に照合します。パイロット版は Windows の「インストールされているアプリ」で **Xpotato Hub (Pilot)** を選んで削除できます。パイロット版の実行ファイルとアンインストール項目が消え、通常版のファイル、登録、データ、およびパイロットデータが保持されることを確認します。タスクデスクを起動して確認する場合は、パイロット版の実行ファイルに `$pilotRoot\tasks.json` の絶対パスを渡し、空きポートを指定します。
