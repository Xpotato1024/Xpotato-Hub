$ErrorActionPreference = 'Stop'

function Assert-FileHash {
    param([string]$Path, [string]$Expected)

    if ((Get-FileHash -LiteralPath $Path -Algorithm SHA256).Hash -ne $Expected) {
        throw "SHA256 mismatch for $Path"
    }
}

function Invoke-InstallerProcess {
    param([string]$Path, [string]$Arguments, [string]$LogPath)

    $process = Start-Process -FilePath $Path -ArgumentList $Arguments -Wait -PassThru -WindowStyle Hidden
    if ($process.ExitCode -ne 0) {
        if (Test-Path -LiteralPath $LogPath -PathType Leaf) {
            Get-Content -LiteralPath $LogPath -Tail 40 | Write-Host
        }
        throw "$Path exited with code $($process.ExitCode)."
    }
}

if ($env:GITHUB_ACTIONS -ne 'true' -or $env:RUNNER_OS -ne 'Windows' -or
    [string]::IsNullOrWhiteSpace($env:RUNNER_TEMP) -or
    -not [IO.Path]::IsPathFullyQualified($env:RUNNER_TEMP)) {
    throw 'Run this smoke test on the Windows GitHub Actions runner with an absolute RUNNER_TEMP.'
}

$repo = (Resolve-Path -LiteralPath (Join-Path $PSScriptRoot '../../..')).Path
$pilotDir = Join-Path $env:LOCALAPPDATA 'Xpotato\hub-pilot'
if (Test-Path -LiteralPath $pilotDir) {
    throw "The default pilot installation path already exists: $pilotDir"
}

$work = Join-Path $env:RUNNER_TEMP "hub-installer-$([guid]::NewGuid().ToString('N'))"
New-Item -ItemType Directory -Path $work | Out-Null
$previousTemp = $env:TEMP
$previousTmp = $env:TMP
try {
    $env:TEMP = $work
    $env:TMP = $work
    $innoSetup = Join-Path $work 'innosetup-6.7.4.exe'
    $nodeZip = Join-Path $work 'node-v26.14.0-win-x64.zip'
    $compilerDir = Join-Path $work 'inno'
    $nodeDir = Join-Path $work 'node-v26.14.0-win-x64'
    $output = Join-Path $work 'output'
    $pilotData = Join-Path $work 'pilot-data'

    Invoke-WebRequest -Uri 'https://github.com/jrsoftware/issrc/releases/download/is-6_7_4/innosetup-6.7.4.exe' -OutFile $innoSetup
    Assert-FileHash $innoSetup 'a549929319f9120716677c685535ca4671e4b937b5fdc87e2585f32d8eb30e8c'
    Invoke-WebRequest -Uri 'https://nodejs.org/dist/v26.14.0/node-v26.14.0-win-x64.zip' -OutFile $nodeZip
    Assert-FileHash $nodeZip '3a86e25cddbf8d669289f91130c59ba6b0d4a0f4726a5a1d85f26ea50806920c'

    $compilerLog = Join-Path $work 'inno-install.log'
    Invoke-InstallerProcess $innoSetup "/VERYSILENT /SUPPRESSMSGBOXES /NORESTART /PORTABLE=1 /DIR=`"$compilerDir`" /LOG=`"$compilerLog`"" $compilerLog
    Expand-Archive -LiteralPath $nodeZip -DestinationPath $work
    New-Item -ItemType Directory -Path $output | Out-Null

    & (Join-Path $nodeDir 'node.exe') (Join-Path $repo 'scripts/distribution/build.mjs') $output
    if ($LASTEXITCODE -ne 0) { throw "SEA build exited with code $LASTEXITCODE." }

    $hubExe = Join-Path $output 'xpotato-hub.exe'
    $nodeLicense = Join-Path $nodeDir 'LICENSE'
    $iscc = Join-Path $compilerDir 'ISCC.exe'
    $iss = Join-Path $PSScriptRoot 'hub.iss'
    $defines = @("/DHubExePath=$hubExe", "/DNodeLicensePath=$nodeLicense", "/DHubOutputDir=$output")
    & $iscc @defines $iss
    if ($LASTEXITCODE -ne 0) { throw "Production installer compilation exited with code $LASTEXITCODE." }
    if (-not (Test-Path -LiteralPath (Join-Path $output 'xpotato-hub-setup-x64.exe') -PathType Leaf)) {
        throw 'The production installer was not created.'
    }
    & $iscc @defines "/DPilotDataRoot=$pilotData" $iss
    if ($LASTEXITCODE -ne 0) { throw "Pilot installer compilation exited with code $LASTEXITCODE." }

    $pilotSetup = Join-Path $output 'xpotato-hub-pilot-setup-x64.exe'
    $silent = '/VERYSILENT /SUPPRESSMSGBOXES /NORESTART'
    $installLog = Join-Path $work 'pilot-install.log'
    Invoke-InstallerProcess $pilotSetup "$silent /LOG=`"$installLog`"" $installLog

    $installedFiles = @{
        'xpotato-hub.exe' = $hubExe
        'LICENSE' = Join-Path $repo 'LICENSE'
        'THIRD_PARTY_NOTICES.md' = Join-Path $repo 'THIRD_PARTY_NOTICES.md'
        'licenses/Node-LICENSE.txt' = $nodeLicense
        'licenses/DADS-LICENSE.txt' = Join-Path $repo 'third_party/dads/LICENSE'
        'licenses/DADS-SOURCE.json' = Join-Path $repo 'third_party/dads/SOURCE.json'
    }
    foreach ($file in $installedFiles.GetEnumerator()) {
        $expected = (Get-FileHash -LiteralPath $file.Value -Algorithm SHA256).Hash
        Assert-FileHash (Join-Path $pilotDir $file.Key) $expected
    }

    $tasksPath = Join-Path $pilotData 'tasks.json'
    $initialJson = Get-Content -LiteralPath $tasksPath -Raw
    $initialData = ConvertFrom-Json -InputObject $initialJson -AsHashtable -NoEnumerate
    $tasks = $initialData
    if ($initialData -is [System.Collections.IDictionary]) { $tasks = $initialData['tasks'] }
    if ($tasks -isnot [array] -or $tasks.Count -ne 0) {
        throw 'The pilot installer did not initialize an empty JSON task collection.'
    }

    & (Join-Path $pilotDir 'xpotato-hub.exe') --help
    if ($LASTEXITCODE -ne 0) { throw "The installed Hub help command exited with code $LASTEXITCODE." }

    # Add valid JSON whitespace so rewriting the empty store is detectable by hash.
    [IO.File]::AppendAllText($tasksPath, "`n  ")
    $marker = Join-Path $pilotData 'smoke-marker.txt'
    [IO.File]::WriteAllText($marker, 'Preserve pilot data across reinstall and uninstall.')
    $tasksHash = (Get-FileHash -LiteralPath $tasksPath -Algorithm SHA256).Hash
    $markerHash = (Get-FileHash -LiteralPath $marker -Algorithm SHA256).Hash

    $reinstallLog = Join-Path $work 'pilot-reinstall.log'
    Invoke-InstallerProcess $pilotSetup "$silent /LOG=`"$reinstallLog`"" $reinstallLog
    Assert-FileHash $tasksPath $tasksHash
    Assert-FileHash $marker $markerHash

    $uninstallLog = Join-Path $work 'pilot-uninstall.log'
    Invoke-InstallerProcess (Join-Path $pilotDir 'unins000.exe') "$silent /LOG=`"$uninstallLog`"" $uninstallLog
    Assert-FileHash $tasksPath $tasksHash
    Assert-FileHash $marker $markerHash
    if (Test-Path -LiteralPath $pilotDir) {
        throw "The pilot installation directory remains after uninstall: $pilotDir"
    }
} finally {
    $env:TEMP = $previousTemp
    $env:TMP = $previousTmp
    # The GitHub-hosted runner destroys its temporary workspace after the job.
}
