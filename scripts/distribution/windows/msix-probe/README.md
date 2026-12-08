# Windows x64 MSIX 実行プローブ

`Xpotato.HubRunner.ExecutionProbe` は、通常ユーザー向けのパッケージ ID と配置を確かめるための独立した試験用パッケージです。対象は Windows 10 バージョン 2004 以降の x64 デスクトップです。Windows が登録する `HubProbe` を起動すると、Hub と Runner の各プローブが現在のパッケージ ID と、自身の exe がそのパッケージのルートにあることを照合します。Hub は同じルートの `RunnerProbe.exe` を絶対パスで起動し、その終了コードを返します。プローブは設定、ユーザーデータ、ネットワークにアクセスしません。

## ビルド

Microsoft の x64 C++ ビルド環境で `probe.cpp` を 2 回コンパイルします。チェックアウト外の検証専用ディレクトリを作業ディレクトリとし、コンパイラーの一時出力もそこへ向けます。既存の Hub・Runner 配布物は入力に使いません。

```powershell
cl.exe /nologo /W4 /O2 /MT /EHsc /DHUB_PROBE /FoHubProbe.obj /FeHubProbe.exe "$source\probe.cpp"
if ($LASTEXITCODE -ne 0) { throw 'Hub probe compile failed.' }
cl.exe /nologo /W4 /O2 /MT /EHsc /FoRunnerProbe.obj /FeRunnerProbe.exe "$source\probe.cpp"
if ($LASTEXITCODE -ne 0) { throw 'Runner probe compile failed.' }
```

`$source` はこのディレクトリの絶対パスです。ビルドを確認した担当者が記録した exe ごとの SHA-256 を `$hubPin` と `$runnerPin` に指定します。入力と同時に渡された未照合のハッシュは出所の証明になりません。`$publisher` には承認済み署名者の証明書に記載された正確な Subject DN を、`$outDir` には既存の検証専用ディレクトリの絶対パスを指定します。

```powershell
node "$source\build.mjs" --publisher $publisher `
  --hub "$outDir\HubProbe.exe" --hub-sha256 $hubPin `
  --runner "$outDir\RunnerProbe.exe" --runner-sha256 $runnerPin `
  --out-dir $outDir
```

ビルドに使うのは Windows SDK 標準インストール配下の最新の x64 `MakeAppx.exe` です。SDK、発行元、ハッシュが揃うまでファイルを生成しません。成功すると `xpotato-hub-runner-probe-x64.unsigned.msix` が生成されます。ビルドは MakeAppx の既定の検証と SHA-256 ブロックマップを使います。署名、証明書ストアの変更、インストールは別工程です。[MakeAppx の検証範囲](https://learn.microsoft.com/en-us/windows/msix/package/create-app-package-with-makeappx-tool)

## 検証

```powershell
node --test scripts/distribution/windows/msix-probe/build.test.mjs
```

ソース fixture は、マニフェストの配置と起動宣言、画像、発行元の XML エスケープ、exe の SHA-256 と x64 ヘッダー、SDK 欠落時の中止を検証します。モック署名者は架空の発行元と固定したハッシュを照合します。

### GitHub ホストの Windows PR ランナー

5分を上限とする CI は、未署名パッケージと同じビルドの exe の照合を `MSIX_UNSIGNED=PASS` と記録します。GitHub ホストの一時 VM 内で試験専用の短命な自己署名証明書を作り、その拇印で指定した証明書でパッケージのコピーに署名します。マシン側の準備として公開証明書だけを一時的に `LocalMachine\TrustedPeople` に登録します。秘密鍵はエクスポートしません。[MSIX 署名手順](https://learn.microsoft.com/en-us/windows/msix/package/sign-msix-package-guide)

署名を検証した後、ジョブ専用の新しいローカル標準ユーザーを作成します。認証情報はメモリ内で生成し、プロファイルを読み込んだ別プロセスをローカルで起動するために使います。一時ディレクトリには試験ユーザーの SID を指定して必要なファイルへの読み取り・実行権限とログファイルへの書き込み権限を付与します。[Windows の別ユーザープロセス起動 API](https://learn.microsoft.com/en-us/windows/win32/api/winbase/nf-winbase-createprocesswithlogonw)

インストールを実行する PowerShell、起動ヘルパー、アプリ起動 API が返した PID の Hub について、試験ユーザーの SID と一致し、非昇格かつ Administrators SID や分割トークンを持たないことを確認します。標準ユーザーが `Add-AppxPackage` で初回登録し、完全名を `MSIX_INSTALL=PASS` に記録します。Hub は CI のイベントを待機し、ヘルパーはその間にプロセスのハンドルを取得してパッケージ ID を照合します。Hub は同じユーザーのセキュリティコンテキストで Runner を起動し、Runner の実際の終了コードを返します。ヘルパーが Hub の終了コード `0` を確認すると `MSIX_ACTIVATION=PASS` を記録します。[Windows のアプリ起動 API](https://learn.microsoft.com/en-us/windows/win32/api/shobjidl_core/nf-shobjidl_core-iapplicationactivationmanager-activateapplication) [Windows の子プロセス起動 API](https://learn.microsoft.com/en-us/windows/win32/api/processthreadsapi/nf-processthreadsapi-createprocessw)

標準ユーザー側の処理は75秒を上限とします。ログオンやバックグラウンドでのアプリ起動がランナー上で失敗した場合は、工程と Windows のエラーまたは HRESULT を記録してジョブを失敗させます。試験用パッケージ、プロファイル、アカウント、証明書と秘密鍵、一時ディレクトリの削除まで成功した時点で `MSIX_STANDARD_USER=PASS` を記録します。

### 標準ユーザーでの受入確認

承認済みの発行元が用意できたら、証明書の Subject とマニフェストの一致を確認し、別途承認された署名済みパッケージを Windows SDK の SignTool で検証します。既存の信頼構成を持つ隔離 Windows 環境の標準ユーザーで初回インストールし、昇格なしで本人だけに登録されること、両方の exe が OS 管理のパッケージルートにあり標準ユーザーがそのルートへ書き込めないことを確認します。パッケージファミリ名に `!HubProbe` を付けたアプリ ID を Windows のアプリ起動 API へ渡し、取得した Hub のプロセス ID と終了コード `0` を記録します。コード `10` はパッケージ ID、`11` はパッケージルート、`12` は実行ファイルの配置、`13` は Runner の起動、`14` は Runner の終了確認の失敗です。[MSIX の署名と発行元](https://learn.microsoft.com/en-us/windows/msix/package/sign-msix-package-guide)

このプローブで検証できるのは同梱のネイティブ exe の配置と起動までです。既存 Node SEA が一時展開した JavaScript の完全性は、別途検証が必要です。
