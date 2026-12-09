param(
    [Parameter(Mandatory)]
    [string]$ArchivePath
)

$ErrorActionPreference = 'Stop'

function Assert-FileHash {
    param([string]$Path, [string]$Expected)

    if ((Get-FileHash -LiteralPath $Path -Algorithm SHA256).Hash -ne $Expected) {
        throw "SHA256 mismatch for $Path"
    }
}

function Invoke-InstallerProcess {
    param([string]$Path, [string]$Arguments, [string]$LogPath, [switch]$ExpectFailure)

    $process = Start-Process -FilePath $Path -ArgumentList $Arguments -Wait -PassThru -WindowStyle Hidden
    if (($process.ExitCode -ne 0) -ne $ExpectFailure.IsPresent) {
        if (Test-Path -LiteralPath $LogPath -PathType Leaf) {
            Get-Content -LiteralPath $LogPath -Tail 40 | Write-Host
        }
        throw "$Path exited with unexpected code $($process.ExitCode)."
    }
}

function Invoke-InstallerCli {
    param([string[]]$Arguments, [int]$ExpectedExitCode, [string]$LogPath, [switch]$RedirectDecline)

    $shell = Join-Path $PSHOME 'pwsh.exe'
    $startInfo = [Diagnostics.ProcessStartInfo]::new($shell)
    $startInfo.UseShellExecute = $false
    $startInfo.CreateNoWindow = $true
    $startInfo.RedirectStandardInput = $RedirectDecline.IsPresent
    foreach ($argument in (@('-NoProfile', '-NonInteractive', '-File', $cliScript) + $Arguments)) {
        $startInfo.ArgumentList.Add($argument)
    }
    $process = [Diagnostics.Process]::Start($startInfo)
    try {
        if ($RedirectDecline) {
            $process.StandardInput.WriteLine('no')
            $process.StandardInput.Close()
        }
        $process.WaitForExit()
        if ($process.ExitCode -ne $ExpectedExitCode) {
            if ($LogPath -and (Test-Path -LiteralPath $LogPath -PathType Leaf)) {
                Get-Content -LiteralPath $LogPath -Tail 40 | Write-Host
            }
            throw "install.ps1 exited with code $($process.ExitCode), expected $ExpectedExitCode."
        }
    } finally {
        $process.Dispose()
    }
}

function Assert-NoHubInstallation {
    param([string[]]$Paths)

    foreach ($path in $Paths) {
        if (Test-Path -LiteralPath $path) {
            throw "Unexpected installation or data path: $path"
        }
    }
}

if ($env:GITHUB_ACTIONS -ne 'true' -or $env:RUNNER_OS -ne 'Windows' -or
    [string]::IsNullOrWhiteSpace($env:RUNNER_TEMP) -or
    -not [IO.Path]::IsPathFullyQualified($env:RUNNER_TEMP)) {
    throw 'Run this smoke test on the Windows GitHub Actions runner with an absolute RUNNER_TEMP.'
}

$expectedArchivePath = [IO.Path]::GetFullPath((Join-Path $env:RUNNER_TEMP 'xpotato-hub-windows-x64-qa.zip'))
if (-not [IO.Path]::IsPathFullyQualified($ArchivePath) -or
    -not [string]::Equals([IO.Path]::GetFullPath($ArchivePath), $expectedArchivePath, [StringComparison]::OrdinalIgnoreCase)) {
    throw 'Supply the absolute path to xpotato-hub-windows-x64-qa.zip directly under RUNNER_TEMP.'
}
$ArchivePath = $expectedArchivePath

$repo = (Resolve-Path -LiteralPath (Join-Path $PSScriptRoot '../../..')).Path
$pilotDir = Join-Path $env:LOCALAPPDATA 'Xpotato\hub-pilot'
$productionDir = Join-Path $env:LOCALAPPDATA 'Xpotato\hub'
$productionData = Join-Path $env:LOCALAPPDATA 'Xpotato\data\hub'
Assert-NoHubInstallation @($pilotDir, $productionDir, $productionData)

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
    $output = Join-Path $work 'setup output'
    $pilotData = Join-Path $work 'pilot-data'

    Invoke-WebRequest -Uri 'https://github.com/jrsoftware/issrc/releases/download/is-6_7_4/innosetup-6.7.4.exe' -OutFile $innoSetup
    Assert-FileHash $innoSetup 'a549929319f9120716677c685535ca4671e4b937b5fdc87e2585f32d8eb30e8c'
    Invoke-WebRequest -Uri 'https://nodejs.org/dist/v26.14.0/node-v26.14.0-win-x64.zip' -OutFile $nodeZip
    Assert-FileHash $nodeZip '3a86e25cddbf8d669289f91130c59ba6b0d4a0f4726a5a1d85f26ea50806920c'

    $compilerLog = Join-Path $work 'inno-install.log'
    Invoke-InstallerProcess $innoSetup "/CURRENTUSER /VERYSILENT /SUPPRESSMSGBOXES /NORESTART /PORTABLE=1 /DIR=`"$compilerDir`" /LOG=`"$compilerLog`"" $compilerLog
    Expand-Archive -LiteralPath $nodeZip -DestinationPath $work
    New-Item -ItemType Directory -Path $output | Out-Null

    $node = Join-Path $nodeDir 'node.exe'
    $hubBuild = Join-Path $repo 'scripts/distribution/build.mjs'
    $missingAsset = & $node $hubBuild $output --passkey-verifier-dir $output 2>&1
    if ($LASTEXITCODE -ne 1 -or "$missingAsset" -notlike '*Missing or empty staged passkey verifier asset: passkey-verifier.mjs*' -or
        (Test-Path -LiteralPath (Join-Path $output 'xpotato-hub.exe'))) {
        throw 'Hub SEA build did not reject the missing staged verifier.'
    }
    & $node (Join-Path $PSScriptRoot 'stage-passkey-verifier.mjs') $output
    if ($LASTEXITCODE -ne 0) { throw "Passkey verifier staging exited with code $LASTEXITCODE." }
    $verifierDir = Join-Path $output 'passkey-verifier'
    $verifierNotices = @{
        'licenses/passkey-verifier-licenses.json' = Join-Path $verifierDir 'passkey-verifier-licenses.json'
        'licenses/passkey-verifier-NOTICES.txt' = Join-Path $verifierDir 'passkey-verifier-NOTICES.txt'
    }
    & $node $hubBuild $output --passkey-verifier-dir $verifierDir
    if ($LASTEXITCODE -ne 0) { throw "Hub SEA build exited with code $LASTEXITCODE." }
    & $node (Join-Path $repo 'scripts/distribution/runner/build.mjs') $output
    if ($LASTEXITCODE -ne 0) { throw "Runner SEA build exited with code $LASTEXITCODE." }

    $hubExe = Join-Path $output 'xpotato-hub.exe'
    $runnerExe = Join-Path $output 'xpotato-runner.exe'
    $hubHash = (Get-FileHash -LiteralPath $hubExe -Algorithm SHA256).Hash
    $runnerHash = (Get-FileHash -LiteralPath $runnerExe -Algorithm SHA256).Hash
    $nodeLicense = Join-Path $nodeDir 'LICENSE'
    $cliLicense = Join-Path $output 'LICENSE'
    $cliScript = Join-Path $output 'install.ps1'
    $notice = Join-Path $output 'NOTICE'
    $utf8 = [Text.UTF8Encoding]::new($false, $true)
    $licenseText = $utf8.GetString([IO.File]::ReadAllBytes((Join-Path $repo 'LICENSE')))
    $licenseText = $licenseText.Replace("`r`n", "`n").Replace("`r", "`n")
    [IO.File]::WriteAllText($cliLicense, $licenseText, $utf8)
    Assert-FileHash $cliLicense 'CFC7749B96F63BD31C3C42B5C471BF756814053E847C10F3EB003417BC523D30'
    Copy-Item -LiteralPath (Join-Path $PSScriptRoot 'install.ps1') -Destination $cliScript
    Copy-Item -LiteralPath (Join-Path $repo 'NOTICE') -Destination $notice

    $iscc = Join-Path $compilerDir 'ISCC.exe'
    $iss = Join-Path $PSScriptRoot 'hub.iss'
    $defines = @("/DHubExePath=$hubExe", "/DNodeLicensePath=$nodeLicense", "/DHubLicensePath=$cliLicense", "/DHubOutputDir=$output", "/DPasskeyVerifierDir=$verifierDir")
    & $iscc @defines "/DRunnerExePath=$runnerExe" $iss
    if ($LASTEXITCODE -ne 0) { throw "Production installer compilation exited with code $LASTEXITCODE." }
    $productionSetup = Join-Path $output 'xpotato-hub-setup-x64.exe'
    if (-not (Test-Path -LiteralPath $productionSetup -PathType Leaf)) {
        throw 'The production installer was not created.'
    }
    & $iscc @defines "/DPilotDataRoot=$pilotData" $iss
    if ($LASTEXITCODE -ne 0) { throw "Pilot installer compilation exited with code $LASTEXITCODE." }

    $pilotSetup = Join-Path $output 'xpotato-hub-pilot-setup-x64.exe'
    $silent = '/VERYSILENT /SUPPRESSMSGBOXES /NORESTART'
    $hubPaths = @($pilotDir, $pilotData, $productionDir, $productionData)
    Assert-NoHubInstallation $hubPaths
    foreach ($setupPath in @($productionSetup, $pilotSetup)) {
        $setupName = [IO.Path]::GetFileNameWithoutExtension($setupPath)
        $missingLog = Join-Path $work "$setupName-missing-consent.log"
        Invoke-InstallerProcess $setupPath "$silent /LOG=`"$missingLog`"" $missingLog -ExpectFailure
        Assert-NoHubInstallation $hubPaths

        $wrongLog = Join-Path $work "$setupName-wrong-consent.log"
        Invoke-InstallerProcess $setupPath "/SILENT /SUPPRESSMSGBOXES /NORESTART /ACCEPTLICENSE=Apache-2.0-extra /LOG=`"$wrongLog`"" $wrongLog -ExpectFailure
        Assert-NoHubInstallation $hubPaths
    }

    $wrongLicense = Join-Path $work 'wrong LICENSE.txt'
    [IO.File]::WriteAllText($wrongLicense, ($licenseText + 'Changed text.'), $utf8)
    $wrongLicenseLog = Join-Path $work 'wrong license setup.log'
    $wrongLicensePaths = @('-SetupPath', $pilotSetup, '-LicensePath', $wrongLicense, '-LogPath', $wrongLicenseLog)
    Invoke-InstallerCli -Arguments $wrongLicensePaths -ExpectedExitCode 2 -RedirectDecline -LogPath $wrongLicenseLog
    Assert-NoHubInstallation ($hubPaths + $wrongLicenseLog)
    Invoke-InstallerCli -Arguments ($wrongLicensePaths + @('-NonInteractive', '-AcceptLicense', 'Apache-2.0')) `
        -ExpectedExitCode 2 -LogPath $wrongLicenseLog
    Assert-NoHubInstallation ($hubPaths + $wrongLicenseLog)

    $cliPaths = @('-SetupPath', $pilotSetup, '-LicensePath', $cliLicense)
    Invoke-InstallerCli -Arguments $cliPaths -ExpectedExitCode 3 -RedirectDecline
    Assert-NoHubInstallation $hubPaths
    Invoke-InstallerCli -Arguments ($cliPaths + '-NonInteractive') -ExpectedExitCode 3
    Assert-NoHubInstallation $hubPaths
    Invoke-InstallerCli -Arguments ($cliPaths + @('-NonInteractive', '-AcceptLicense', 'Apache-2.0-extra')) -ExpectedExitCode 2
    Assert-NoHubInstallation $hubPaths

    $installLog = Join-Path $output 'pilot install.log'
    Invoke-InstallerCli -Arguments ($cliPaths + @('-NonInteractive', '-AcceptLicense', 'Apache-2.0', '-LogPath', $installLog)) `
        -ExpectedExitCode 0 -LogPath $installLog

    $installedFiles = @{
        'xpotato-hub.exe' = $hubExe
        'LICENSE' = $cliLicense
        'NOTICE' = $notice
        'THIRD_PARTY_NOTICES.md' = Join-Path $repo 'THIRD_PARTY_NOTICES.md'
        'licenses/Node-LICENSE.txt' = $nodeLicense
        'licenses/DADS-LICENSE.txt' = Join-Path $repo 'third_party/dads/LICENSE'
        'licenses/DADS-SOURCE.json' = Join-Path $repo 'third_party/dads/SOURCE.json'
    }
    $installedFiles += $verifierNotices
    foreach ($file in $installedFiles.GetEnumerator()) {
        $expected = (Get-FileHash -LiteralPath $file.Value -Algorithm SHA256).Hash
        Assert-FileHash (Join-Path $pilotDir $file.Key) $expected
    }

    Assert-NoHubInstallation @((Join-Path $pilotDir 'xpotato-runner.exe'))

    $tasksPath = Join-Path $pilotData 'tasks.json'
    $initialJson = Get-Content -LiteralPath $tasksPath -Raw
    $initialData = ConvertFrom-Json -InputObject $initialJson -AsHashtable -NoEnumerate
    $tasks = $initialData
    if ($initialData -is [System.Collections.IDictionary]) { $tasks = $initialData['tasks'] }
    if ($tasks -isnot [array] -or $tasks.Count -ne 0) {
        throw 'The pilot installer did not initialize an empty JSON task collection.'
    }

    $fixturePath = Join-Path $work 'sea-acceptance-tasks.json'
    $fixtureTimestamp = '2026-12-05T00:00:00.000Z'
    $fixtureTasks = foreach ($taskId in @('mcp-fixture-allow', 'mcp-fixture-deny')) {
        @{
            id = $taskId
            title = 'fixture'
            owner = 'fixture'
            project = 'fixture'
            status = '準備済'
            nextAction = 'fixture'
            updatedAt = $fixtureTimestamp
            deadline = $null
            sourceUrl = $null
            progressThread = $null
            progressRef = $null
            verifiedAt = $null
            completionNote = ''
            notes = ''
        }
    }
    $fixture = @{
        schemaVersion = 1
        revision = 1
        seededAt = $fixtureTimestamp
        updatedAt = $fixtureTimestamp
        sourceNote = 'synthetic'
        sourceThread = 'https://example.invalid/'
        tasks = $fixtureTasks
        history = @()
    }
    [IO.File]::WriteAllText($fixturePath, (ConvertTo-Json -InputObject $fixture -Depth 5), $utf8)

    # Give the SEA suite a child-only environment without runner credentials or PATH entries.
    $seaTest = [Diagnostics.ProcessStartInfo]::new($node)
    $seaTest.UseShellExecute = $false
    $seaTest.CreateNoWindow = $true
    $seaTest.WorkingDirectory = $work
    $seaTest.ArgumentList.Add('--no-global-search-paths')
    $seaTest.ArgumentList.Add('--test')
    $seaTest.ArgumentList.Add((Join-Path $repo 'scripts/distribution/sea.test.mjs'))
    $seaTest.ArgumentList.Add((Join-Path $repo 'scripts/distribution/runner/sea.test.mjs'))
    $seaTest.Environment.Clear()
    $seaTest.Environment['SystemRoot'] = $env:SystemRoot
    $seaTest.Environment['TEMP'] = $work
    $seaTest.Environment['TMP'] = $work
    $seaTest.Environment['PATH'] = ''
    $seaTest.Environment['HUB_SEA_TEST_EXE'] = Join-Path $pilotDir 'xpotato-hub.exe'
    $seaTest.Environment['HUB_SEA_TEST_DATA'] = $fixturePath
    $seaTest.Environment['HUB_SEA_TEST_MCP_DATA'] = $fixturePath
    $seaTest.Environment['HUB_SEA_TEST_VERIFIER_SHA256'] = (Get-FileHash -LiteralPath (Join-Path $verifierDir 'passkey-verifier.mjs') -Algorithm SHA256).Hash
    $seaTest.Environment['RUNNER_SEA_TEST_EXE'] = $runnerExe
    $seaProcess = [Diagnostics.Process]::Start($seaTest)
    try {
        $seaProcess.WaitForExit()
        if ($seaProcess.ExitCode -ne 0) {
            throw "Hub or Runner SEA acceptance tests exited with code $($seaProcess.ExitCode)."
        }
    } finally {
        $seaProcess.Dispose()
    }

    # Add valid JSON whitespace so rewriting the empty store is detectable by hash.
    [IO.File]::AppendAllText($tasksPath, "`n  ")
    $marker = Join-Path $pilotData 'smoke-marker.txt'
    [IO.File]::WriteAllText($marker, 'Preserve pilot data across reinstall and uninstall.')
    $tasksHash = (Get-FileHash -LiteralPath $tasksPath -Algorithm SHA256).Hash
    $markerHash = (Get-FileHash -LiteralPath $marker -Algorithm SHA256).Hash

    $reinstallLog = Join-Path $work 'pilot-reinstall.log'
    Invoke-InstallerProcess $pilotSetup "$silent /acceptlicense=apache-2.0 /LOG=`"$reinstallLog`"" $reinstallLog
    Assert-FileHash $tasksPath $tasksHash
    Assert-FileHash $marker $markerHash

    $uninstallLog = Join-Path $work 'pilot-uninstall.log'
    Invoke-InstallerProcess (Join-Path $pilotDir 'unins000.exe') "$silent /LOG=`"$uninstallLog`"" $uninstallLog
    Assert-FileHash $tasksPath $tasksHash
    Assert-FileHash $marker $markerHash
    if (Test-Path -LiteralPath $pilotDir) {
        throw "The pilot installation directory remains after uninstall: $pilotDir"
    }
    Assert-NoHubInstallation @($productionDir, $productionData)

    # Verify the payload of the exact stock Setup that will enter the archive.
    if ($env:HUB_GUI_CONSENT_RUNNER -cne 'github-hosted') {
        throw 'Stock installer inspection requires the disposable GitHub-hosted Windows job.'
    }
    if ($env:LOCALAPPDATA -ine [Environment]::GetFolderPath('LocalApplicationData')) {
        throw 'The stock installer smoke requires the Windows LocalApplicationData directory.'
    }
    $productionParents = @()
    foreach ($parent in @((Split-Path -Parent $productionData), (Split-Path -Parent $productionDir))) {
        if (Test-Path -LiteralPath $parent) {
            $directory = Get-Item -LiteralPath $parent -Force
            if (-not $directory.PSIsContainer -or ($directory.Attributes -band [IO.FileAttributes]::ReparsePoint)) {
                throw "Unexpected stock smoke directory: $parent"
            }
        } else {
            $productionParents += $parent
        }
    }

    $productionLog = Join-Path $work 'production-install.log'
    $productionUninstall = Join-Path $productionDir 'unins000.exe'
    try {
        Invoke-InstallerProcess $productionSetup "$silent /ACCEPTLICENSE=Apache-2.0 /LOG=`"$productionLog`"" $productionLog
        Assert-FileHash (Join-Path $productionDir 'xpotato-hub.exe') $hubHash
        Assert-FileHash (Join-Path $productionDir 'xpotato-runner.exe') $runnerHash
        foreach ($file in $verifierNotices.GetEnumerator()) {
            Assert-FileHash (Join-Path $productionDir $file.Key) (Get-FileHash -LiteralPath $file.Value -Algorithm SHA256).Hash
        }
    } finally {
        try {
            if (Test-Path -LiteralPath $productionUninstall -PathType Leaf) {
                $productionUninstallLog = Join-Path $work 'production-uninstall.log'
                Invoke-InstallerProcess $productionUninstall "$silent /LOG=`"$productionUninstallLog`"" $productionUninstallLog
            }
        } finally {
            if (Test-Path -LiteralPath $productionData -PathType Container) {
                [IO.File]::Delete((Join-Path $productionData 'tasks.json'))
                [IO.Directory]::Delete($productionData)
            }
            foreach ($parent in $productionParents) {
                if (Test-Path -LiteralPath $parent -PathType Container) {
                    [IO.Directory]::Delete($parent)
                }
            }
            Assert-NoHubInstallation (@($productionDir, $productionData) + $productionParents)
        }
    }

    Write-Host "Stock installer payload SHA256: Hub=$hubHash Runner=$runnerHash"
    Compress-Archive -LiteralPath @($productionSetup, $cliScript, $cliLicense, $notice) -DestinationPath $ArchivePath
    if ($env:GITHUB_OUTPUT -and $env:HUB_GUI_CONSENT_RUNNER -ceq 'github-hosted') {
        Add-Content -LiteralPath $env:GITHUB_OUTPUT -Value "gui-build-root=$work"
    }
} finally {
    $env:TEMP = $previousTemp
    $env:TMP = $previousTmp
    # The GitHub-hosted runner destroys its temporary workspace after the job.
}
