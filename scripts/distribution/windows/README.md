# Windows x64 ユーザー単位セットアップ

署名なしの単体インストーラーです。Node.js の別途インストールは不要です。配布対象はローカル台帳のプロジェクト概要、localhost の端末・作業管理と API、ローカル stdio MCP です。MCP は既定で読み取り専用です。明示設定により本人許可済みのタスクの引き受け・進捗・結果提出を台帳へ記録できます。GitHub のライブレビュー画面や MCP クライアントの設定は同梱しません。

## 通常起動でプロバイダー状態の前提を確認する

インストール済みの Hub をスタートメニューから起動し、同じ Windows ユーザーの PowerShell で `curl.exe -fsSI http://127.0.0.1:4317/management` を実行します。`200` と `X-Hub-Provider-Startup` ヘッダーを確認します。別ポートで起動した場合はそのポートを使います。ソース版の通常起動でも同じヘッダーを使います。

ヘッダーの先頭は `v1` です。通常インストール直後の値は `runner-review=not-configured; owner-binding=unverified; provider-grants=unverified; observations=unavailable` です。

| 診断値 | 確認すること |
| --- | --- |
| `runner-review=not-configured` | 通常起動に差し戻し用の登録 Runner 設定が渡されていません。登録済みの環境を検証する場合は、承認済みの差し戻し設定を使って起動したプロセスか確認します。 |
| `runner-review=settings-validated` | 既存の差し戻し設定が通常起動時の検証を通りました。有効な Runner 登録は既存の登録手順で照合します。 |
| `owner-binding=unverified` | 通常版の配置、Windows の実行 SID、保護付き選択ファイルのいずれかを確認できませんでした。通常インストーラーはこのファイルを作成しません。 |
| `owner-binding=selector-validated` | 通常版の配置と Windows の実行 SID に対し、起動時に保護付きの選択ファイルを読み取れました。Runner の現行登録、論理プロファイル、プロバイダー承認は別途照合が必要です。 |
| `provider-grants=unverified` | 所有者が管理する承認原本とその読取境界を、同じ登録対象に対して確認する必要があります。導入状態と公式ログイン状態にはそれぞれ対応する承認を使います。 |
| `observations=unavailable` | 通常起動には検証済みの状態読取経路がありません。導入状態と公式ログイン状態は「未確認」です。受入には、所有者の配備で現行の登録・承認に結び付いた観測を通常設定から確認する手順が必要です。 |

完全な登録レビュー設定と保護付き選択ファイルを使う通常版では、既存の Runner 設定を指定して `xpotato-runner.exe <絶対パスの構成 JSON> provider-registration-status` を実行できます。接続先は設定済みの `127.0.0.1` の登録レビュー HTTPS リスナーです。認証済み Runner の応答は `{"registered":true}` または `{"registered":false}` です。`true` は現行の登録と選択ファイルの一致を示し、プロバイダー承認と観測は別途確認します。[登録診断の契約](../../../docs/architecture/provider-setup-runner-wiring.md)

確認記録には、版、起動経路（ソース、配布 exe、インストール済みのスタートメニュー）、HTTP ステータス、この診断ヘッダーだけを残します。合成データで診断値が一致すればその起動経路での診断を確認済みと記録できます。配備済みの所有者設定や実際のプロバイダー状態を確認済みとするには対象環境での照合が必要です。[登録と承認の契約](../../../docs/architecture/provider-setup-runner-wiring.md)

## ビルド

Inno Setup 6.7.4 と、SHA-256 を照合して展開した公式 Node.js 26.14.0 Windows x64 配布物を使い、通常ユーザーの PowerShell で実行します。`$repo` にはリリース対象のコミットに固定したチェックアウトを、`$buildDir` にはチェックアウト外の空の既存ディレクトリを指定します。入力と出力には展開先を把握している実ディレクトリを使い、ジャンクションやシンボリックリンク経由のパスは避けます。

```powershell
$iscc = 'C:\Program Files (x86)\Inno Setup 6\ISCC.exe'
$repo = 'C:\src\xpotato-hub'
$nodeDir = 'C:\verified-tools\node-v26.14.0-win-x64'
$node = Join-Path $nodeDir 'node.exe'
$nodeLicense = Join-Path $nodeDir 'LICENSE'
$buildDir = 'C:\local-builds\hub-installer'

$compiler = (Get-Item -LiteralPath $iscc -ErrorAction Stop).VersionInfo
if ($compiler.FileMajorPart -ne 6 -or $compiler.FileMinorPart -ne 7 -or $compiler.FileBuildPart -ne 4) {
    throw 'Inno Setup 6.7.4 is required.'
}
$repo = (Get-Item -LiteralPath $repo -ErrorAction Stop).FullName
$nodeLicense = (Get-Item -LiteralPath $nodeLicense -ErrorAction Stop).FullName
$buildDir = (Get-Item -LiteralPath $buildDir -ErrorAction Stop).FullName.TrimEnd('\')
if (-not (Test-Path -LiteralPath $buildDir -PathType Container) -or
    $buildDir.Equals($repo, [StringComparison]::OrdinalIgnoreCase) -or
    $buildDir.StartsWith($repo + '\', [StringComparison]::OrdinalIgnoreCase)) {
    throw 'Use an existing output directory outside the checkout.'
}

& $node (Join-Path $repo 'scripts/distribution/windows/stage-passkey-verifier.mjs') $buildDir
if ($LASTEXITCODE -ne 0) { throw 'Passkey verifier staging failed.' }
$verifierDir = Join-Path $buildDir 'passkey-verifier'
& $node (Join-Path $repo 'scripts/distribution/build.mjs') $buildDir --passkey-verifier-dir $verifierDir
if ($LASTEXITCODE -ne 0) { throw 'Hub SEA build failed.' }
& $node (Join-Path $repo 'scripts/distribution/runner/build.mjs') $buildDir
if ($LASTEXITCODE -ne 0) { throw 'Runner SEA build failed.' }
$hubExe = Join-Path $buildDir 'xpotato-hub.exe'
$runnerExe = Join-Path $buildDir 'xpotato-runner.exe'
Get-FileHash -LiteralPath @($hubExe, $runnerExe) -Algorithm SHA256

$dadsLicense = Join-Path $repo 'third_party\dads\LICENSE'
$dadsSource = Get-Content -LiteralPath (Join-Path $repo 'third_party\dads\SOURCE.json') -Raw | ConvertFrom-Json
if ((Get-FileHash -LiteralPath $dadsLicense -Algorithm SHA256).Hash -ne $dadsSource.sourceSHA256.license) {
    throw 'The DADS LICENSE does not match SOURCE.json.'
}

$hubLicense = Join-Path $buildDir 'LICENSE'
$utf8 = [Text.UTF8Encoding]::new($false, $true)
$licenseText = $utf8.GetString([IO.File]::ReadAllBytes((Join-Path $repo 'LICENSE')))
$licenseText = $licenseText.Replace("`r`n", "`n").Replace("`r", "`n")
if ([Convert]::ToHexString([Security.Cryptography.SHA256]::HashData($utf8.GetBytes($licenseText))) -cne
    'CFC7749B96F63BD31C3C42B5C471BF756814053E847C10F3EB003417BC523D30') {
    throw 'The LICENSE file does not match the official Apache License 2.0 text.'
}
[IO.File]::WriteAllText($hubLicense, $licenseText, $utf8)

$iss = Join-Path $repo 'scripts\distribution\windows\hub.iss'
$defines = @(
    "/DHubExePath=$hubExe"
    "/DNodeLicensePath=$nodeLicense"
    "/DHubLicensePath=$hubLicense"
    "/DPasskeyVerifierDir=$verifierDir"
    "/DHubOutputDir=$buildDir"
)
& $iscc @defines "/DRunnerExePath=$runnerExe" $iss
if ($LASTEXITCODE -ne 0) { throw "ISCC exited with code $LASTEXITCODE." }
```

ステージングは公式 ZIP 内の npm を使い、一時ディレクトリにコピーした `package-lock.json` から `npm ci --ignore-scripts` で依存関係を取得します。esbuild の Windows 用オプション依存も取得します。署名検証が通ると、ESM と通知 2 点を `$buildDir\passkey-verifier` に配置します。SEA と Inno Setup には同じディレクトリを指定します。インストール先の `licenses` に `passkey-verifier-licenses.json` と `passkey-verifier-NOTICES.txt` が入ります。

出力は `$buildDir\xpotato-hub-setup-x64.exe` です。配布前に Hub の Apache License 2.0 全文と `NOTICE`、Node.js のビルドに対応するライセンス全文、DADS の `LICENSE` と `SOURCE.json`、パスキー検証ライブラリの通知 2 点がそれぞれ収録されていることを確認します。検証ライブラリの一覧と原文は上流の配布物と照合します。CLI 用には検証済みのセットアップ実行ファイルと同じ配布元から `install.ps1` と `LICENSE` も取得できるようにします。

通常版は同じインストール先に `xpotato-hub.exe` と `xpotato-runner.exe` を配置します。配布判定では、使い捨て Windows 環境で通常版を展開し、両実行ファイルとパスキー検証ライブラリの通知 2 点の SHA-256 を、同じリリースビルドの記録と照合します。Runner の登録と起動は別の操作です。

## インストールと起動

GUI では、通常ユーザーで検証済みのセットアップ実行ファイルを開き、ライセンス画面で Apache License 2.0 の全文を確認します。同意を選択して先に進むと、`%LOCALAPPDATA%\Xpotato\hub` にインストールできます。再インストールでも同じ画面で同意を選択します。

CLI では、検証済みの `xpotato-hub-setup-x64.exe`、`install.ps1`、`LICENSE` を同じフォルダーにダウンロードし、通常ユーザーの PowerShell 7 で実行します。CLI は対話・非対話の両方で `LICENSE` を UTF-8 として読み、改行を LF に揃えた全文の SHA-256 を公式原文の値と照合します。不一致の場合は終了コード `2` で中止します。この照合の対象はライセンス本文です。[Apache License 2.0 の公式原文](https://www.apache.org/licenses/LICENSE-2.0.txt)

対話モードではライセンス全文の表示後、同意する場合は `yes` と入力します。空入力、その他の回答、入力終了で中止します。

```powershell
.\install.ps1
```

自動化では事前に同じ `LICENSE` を確認し、`-NonInteractive` と `-AcceptLicense Apache-2.0` を指定します。コンソール入出力をリダイレクトする環境でも、この明示指定が必要です。パスは `-SetupPath` と `-LicensePath` で上書きでき、セットアップログの出力先は `-LogPath` で指定できます。

```powershell
.\install.ps1 -NonInteractive -AcceptLicense Apache-2.0
```

セットアップ実行ファイルを直接サイレント実行する場合は、`/SILENT` または `/VERYSILENT` に加えて `/ACCEPTLICENSE=Apache-2.0` を独立した引数として指定します。`/SUPPRESSMSGBOXES` を指定した場合にも同意が必要です。同意は各実行に適用されます。GUI は引数の有無にかかわらずライセンス画面での選択を求めます。

インストール後は、スタートメニューの **Xpotato Hub** から手動で起動し、`http://127.0.0.1:4317/project/` を開きます。ショートカットは `--data` と `--port 4317` を指定します。MCP を利用する場合は、クライアント側でインストール済みの実行ファイル、データの絶対パス、許可するタスク ID を設定します。引数は [ローカル実行ファイルの説明](../README.md) を参照してください。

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
$installScript = Join-Path $repo 'scripts\distribution\windows\install.ps1'
& $installScript -SetupPath $pilotSetup -LicensePath $hubLicense -LogPath $setupLog `
    -NonInteractive -AcceptLicense Apache-2.0
if ($LASTEXITCODE -ne 0) { throw "Pilot setup exited with code $LASTEXITCODE. See $setupLog." }
```

パイロット版は `%LOCALAPPDATA%\Xpotato\hub-pilot` を使います。AppId とプログラムグループ名は通常版と別です。ショートカットは作成せず、Windows に登録する項目はパイロット版自身のアンインストール項目だけです。サイレントモードで実行します。データパスはコンパイル時に固定され、セットアップ対象ユーザーが書き込める必要があります。このため、パイロット版はその検証環境でのみ使います。

初回は `$pilotRoot\tasks.json` が生成されることを確認します。ファイルの SHA-256 と更新時刻を記録し、再インストール後とアンインストール後に照合します。パイロット版は Windows の「インストールされているアプリ」で **Xpotato Hub (Pilot)** を選んで削除できます。パイロット版の実行ファイルとアンインストール項目が消え、通常版のファイル、登録、データ、およびパイロットデータが保持されることを確認します。Hub の概要を起動して確認する場合は、パイロット版の実行ファイルに `$pilotRoot\tasks.json` の絶対パスを渡し、空きポートを指定します。

## 対話操作の確認

GitHub Actions では通常版とパイロット版をコンパイルし、同意引数が欠落または不正なサイレント実行、CLI のリダイレクト入力と同意引数の欠落・不正を検証します。改変した `LICENSE` を CLI に渡すと、対話モードを指定した呼び出しと、同意引数付きの非対話実行の両方が終了コード `2` を返し、セットアップログ、インストール先、データが作成されないことを確認します。パイロット版は CLI 経由で明示的に同意してインストールし、同梱ファイルのハッシュと再インストール・アンインストール後のデータを照合します。

通常版とパイロット版の Inno Setup は、CI が SHA-256 で照合した同じ `LICENSE` ファイルをライセンス画面とインストール先へのコピーに使います。スモークテスト成功後、同じ出力から通常版の `xpotato-hub-setup-x64.exe`、`install.ps1`、`LICENSE`、`NOTICE` を `xpotato-hub-windows-x64-qa.zip` の直下にまとめます。プライベートリポジトリでは、ZIP を検証用の GitHub Actions 成果物として実行結果の Artifacts 欄に掲載します。保持期間は 3 日です。[アップロードアクションの固定コミット](https://github.com/actions/upload-artifact/commit/bbbca2ddaa5d8feaa63e36b76fdaad77386f024f)

GUI は Windows の対話セッションで通常版を起動して確認します。`/ACCEPTLICENSE=Apache-2.0` を付けた場合もライセンス全文が表示され、初期状態のままでは先に進めないことを確認します。キャンセル後に Hub のインストール先とデータが作成されていないことを確認し、再度起動して同意を選択するとインストールできることを確認します。CLI の対話操作はインストール前の状態で実行し、全文が表示されることと、`no`、空入力、入力終了でインストール先とデータが作成されないことを確認します。
