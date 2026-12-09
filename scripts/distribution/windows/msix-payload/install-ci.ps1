param(
    [Parameter(Mandatory)][string]$Publisher,
    [Parameter(Mandatory)][string]$Family,
    [Parameter(Mandatory)][string]$UnsignedSha,
    [Parameter(Mandatory)][string]$HubSha,
    [Parameter(Mandatory)][string]$RunnerSha,
    [Parameter(Mandatory)][string]$NodeSha,
    [Parameter(Mandatory)][string]$SignTool
)

$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest
if ($env:GITHUB_ACTIONS -cne 'true' -or $env:GITHUB_EVENT_NAME -cne 'pull_request' -or
    $env:RUNNER_ENVIRONMENT -cne 'github-hosted' -or $env:RUNNER_OS -cne 'Windows' -or
    $env:GITHUB_SHA -cnotmatch '^[a-f0-9]{40}$' -or
    $env:GITHUB_RUN_ID -notmatch '^\d+$' -or $env:GITHUB_RUN_ATTEMPT -notmatch '^\d+$' -or
    $Publisher -cne "CN=Xpotato MSIX CI Fixture $env:GITHUB_RUN_ID-$env:GITHUB_RUN_ATTEMPT" -or
    $Family -cnotmatch '^Xpotato\.HubRunner\.Runtime_([0-9a-hjkmnp-tv-z]{13})$') {
    throw 'Expected the GitHub-hosted Windows PR runner and exact synthetic publisher and family.'
}
$publisherId = $Matches[1]
$runnerTemp = (Get-Item -LiteralPath $env:RUNNER_TEMP).FullName
$root = Get-Item -LiteralPath (Get-Location).ProviderPath
if ($root.Parent.FullName -cne $runnerTemp -or $root.Name -cnotmatch '^msix-runtime-[a-f0-9]{32}$' -or
    ($root.Attributes -band [IO.FileAttributes]::ReparsePoint)) {
    throw 'Expected the owned runtime build directory.'
}
$identity = [Security.Principal.WindowsIdentity]::GetCurrent()
try {
    $principal = [Security.Principal.WindowsPrincipal]::new($identity)
    $role = [Security.Principal.WindowsBuiltInRole]::Administrator
    $isAdministrator = $principal.IsInRole($role)
    Write-Host "MSIX_RUNTIME_CALLER_ROLE principal_type=$($principal.GetType().FullName) role_type=$($role.GetType().FullName) role=$role role_value=$([int]$role) enabled=$isAdministrator"
    if (!$isAdministrator) {
        throw 'Expected an elevated CI caller.'
    }
    $sid = $identity.User.Value
} finally {
    $identity.Dispose()
}
Write-Host "MSIX_RUNTIME_CALLER=HOSTED_ELEVATED revision=$env:GITHUB_SHA"

$name = 'Xpotato.HubRunner.Runtime'
$fullName = '{0}_0.1.0.0_x64__{1}' -f $name, $publisherId
$unsigned = Join-Path $root.FullName 'hub-runner-runtime.unsigned.msix'
$signed = Join-Path $root.FullName 'hub-runner-runtime.signed.msix'
$activator = Join-Path $root.FullName 'ActivateRuntime.exe'
$installedRoot = $null

function Get-Registration {
    Get-AppxPackage -Name $name | Where-Object { $_.PackageFullName -ceq $fullName }
}

function Assert-Hash($path, $pin) {
    if ((Get-FileHash -LiteralPath $path -Algorithm SHA256).Hash -ine $pin) {
        throw "SHA-256 mismatch: $path"
    }
}

function Invoke-Cleanup($label, [scriptblock]$action) {
    try {
        & $action
        Write-Host "MSIX_RUNTIME_$($label)=PASS"
    } catch {
        $failures.Add($label)
        Write-Warning "MSIX_RUNTIME_$($label)=FAIL $($_.Exception.Message)"
    }
}

function Start-Activation($app, $applicationArgs, $stopEvent = '-', $receipt = '-', [switch]$CaptureExitReport, [switch]$AuthorityFixture) {
    $exe = Join-Path $installedRoot ($app + 'Boot.exe')
    # Preserve the inner quotes around the fixture path through the helper's wmain.
    $arguments = @("$Family!$app", $applicationArgs, $fullName, $exe, $sid, $stopEvent, $receipt)
    if ($AuthorityFixture) { $arguments += '--ci-authority-rendezvous' }
    $arguments = $arguments |
        ForEach-Object { '"' + $_.Replace('"', '\"') + '"' }
    $start = [Diagnostics.ProcessStartInfo]::new($activator, ($arguments -join ' '))
    $start.UseShellExecute = $false
    $start.RedirectStandardOutput = $CaptureExitReport.IsPresent
    $start.WorkingDirectory = $root.FullName
    [Diagnostics.Process]::Start($start)
}

function Stop-Activation($helper) {
    try {
        if (!$helper.HasExited) {
            $helper.Kill()
            if (!$helper.WaitForExit(5000)) { throw "Activation helper $($helper.Id) did not stop." }
        }
    } catch {
        $failures.Add('ACTIVATOR_CLEANUP')
        throw
    } finally {
        $helper.Dispose()
    }
}

function Stop-InstalledProcesses {
    if (!$installedRoot) { return }
    # Recover if activation did not return a usable PID. Stop launchers before their job-owned Node.
    $paths = @('HubBoot.exe', 'RunnerBoot.exe', 'bin\node.exe') |
        ForEach-Object { Join-Path $installedRoot $_ }
    $candidates = Get-CimInstance Win32_Process -Filter "Name='HubBoot.exe' OR Name='RunnerBoot.exe' OR Name='node.exe'" -OperationTimeoutSec 5
    foreach ($path in $paths) {
        foreach ($candidate in $candidates | Where-Object { $_.ExecutablePath -ieq $path }) {
            $process = Get-Process -Id $candidate.ProcessId -ErrorAction SilentlyContinue
            if (!$process) { continue }
            try {
                $null = $process.Handle
                if ($process.HasExited -or $process.MainModule.FileName -ine $path) { continue }
                if ((Invoke-CimMethod -InputObject $candidate -MethodName GetOwnerSid -OperationTimeoutSec 5).Sid -cne $sid) {
                    throw "Cannot confirm ownership of pid=$($candidate.ProcessId) at $path."
                }
                if (!$process.HasExited) {
                    $process.Kill()
                    if (!$process.WaitForExit(5000)) { throw "Owned process $($process.Id) did not stop." }
                }
            } catch {
                if (!$process.HasExited) { throw }
            } finally {
                $process.Dispose()
            }
        }
    }
}

function Get-UnpackagedFileObject($data) {
    $summary = & (Join-Path $root.FullName 'FileObject.exe') $data
    if ($LASTEXITCODE -ne 0 -or $summary -isnot [string] -or
        $summary -cnotmatch '^S-1(?:-[0-9]+)+:[0-9a-f]{64}:[0-9a-f]{16}:[0-9a-f]{32}:O:[A-Za-z0-9:;()\-]+$') {
        throw 'Unpackaged fixture read did not produce a valid token, payload, file identity and protection summary.'
    }
    return $summary
}

function Invoke-HubSmoke {
    $data = Join-Path $root.FullName 'fixture tasks.json'
    $receipt = Join-Path $root.FullName 'hub-activation.pid'
    $id = 'msix-runtime-' + [guid]::NewGuid().ToString('N')
    $timestamp = '2026-12-05T00:00:00.000Z'
    $fixture = @{
        schemaVersion = 1; revision = 1; seededAt = $timestamp; updatedAt = $timestamp
        sourceNote = 'synthetic'; sourceThread = 'https://example.invalid/'; history = @()
        tasks = @(@{
            id = $id; title = 'Installed Hub fixture'; owner = 'fixture'; project = 'fixture'
            status = (-join [char[]]@(0x6e96, 0x5099, 0x6e08)); nextAction = 'fixture'; updatedAt = $timestamp
            deadline = $null; sourceUrl = $null; progressThread = $null; progressRef = $null
            verifiedAt = $null; completionNote = ''; notes = ''
        })
    }
    [IO.File]::WriteAllText($data, ($fixture | ConvertTo-Json -Depth 5))
    $before = Get-UnpackagedFileObject $data
    $eventName = "Local\XpotatoMsixRuntime-$id"
    $event = [Threading.EventWaitHandle]::new($false, 'ManualReset', $eventName)
    $helper = $null
    $httpPassed = $false
    try {
        Add-Type -AssemblyName System.Net.Http
        $handler = [Net.Http.HttpClientHandler]::new()
        $handler.AllowAutoRedirect = $false
        $handler.UseProxy = $false
        $http = [Net.Http.HttpClient]::new($handler)
        $http.Timeout = [TimeSpan]::FromSeconds(2)
        try {
            # CI HubBoot requires the same handle summary before and after its native read, then starts Node.
            $helper = Start-Activation Hub ('--data "' + $data + '" ' + $before) $eventName $receipt
            $clock = [Diagnostics.Stopwatch]::StartNew()
            $origin = $null
            do {
                if ($helper.HasExited) { throw "Hub activation helper exited $($helper.ExitCode) before HTTP checks." }
                if (Test-Path -LiteralPath $receipt) {
                    $hubPid = ''
                    try { $hubPid = [IO.File]::ReadAllText($receipt).Trim() } catch [IO.IOException] {
                        # The helper may still be closing its receipt.
                    }
                    if ($hubPid -match '^[1-9]\d*$') {
                        $node = @(Get-CimInstance Win32_Process -Filter "ParentProcessId=$hubPid AND Name='node.exe'" -OperationTimeoutSec 3 |
                            Where-Object { $_.ExecutablePath -ieq (Join-Path $installedRoot 'bin\node.exe') })
                        if ($node.Count -eq 1) {
                            $listen = @(Get-NetTCPConnection -OwningProcess $node[0].ProcessId -State Listen -ErrorAction SilentlyContinue)
                            if ($listen.Count -gt 1 -or ($listen.Count -eq 1 -and $listen[0].LocalAddress -cne '127.0.0.1')) {
                                throw 'Installed Hub Node process has unexpected listeners.'
                            }
                            if ($listen.Count -eq 1) { $origin = "http://127.0.0.1:$($listen[0].LocalPort)" }
                        }
                    }
                }
                if (!$origin) { Start-Sleep -Milliseconds 200 }
            } while (!$origin -and $clock.Elapsed.TotalSeconds -lt 16)
            if (!$origin) { throw 'No loopback listener from the installed Hub process within 16 seconds.' }

            foreach ($asset in @(
                @{ route = '/project/'; file = 'project-overview/index.html'; type = 'text/html' }
                @{ route = '/project/styles.css'; file = 'project-overview/styles.css'; type = 'text/css' }
                @{ route = '/api/tasks'; file = $null; type = 'application/json' }
            )) {
                $response = $http.GetAsync($origin + $asset.route).GetAwaiter().GetResult()
                try {
                    if ([int]$response.StatusCode -ne 200 -or $response.Content.Headers.ContentType.MediaType -cne $asset.type) {
                        throw "Unexpected installed Hub response for $($asset.route): $($response.StatusCode)."
                    }
                    if ($asset.file) {
                        $verified = Join-Path $root.FullName "layout/$($asset.file)"
                        $bytes = $response.Content.ReadAsByteArrayAsync().GetAwaiter().GetResult()
                        $stream = [IO.MemoryStream]::new($bytes)
                        try {
                            if ((Get-FileHash -InputStream $stream).Hash -cne (Get-FileHash -LiteralPath $verified).Hash) {
                                throw "Installed Hub served unexpected bytes for $($asset.route)."
                            }
                        } finally {
                            $stream.Dispose()
                        }
                    } else {
                        $tasks = $response.Content.ReadAsStringAsync().GetAwaiter().GetResult() | ConvertFrom-Json
                        if ($tasks.revision -ne 1 -or @($tasks.tasks).Count -ne 1 -or $tasks.tasks[0].id -cne $id -or
                            $tasks.tasks[0].title -cne 'Installed Hub fixture') {
                            throw 'Installed Hub did not return the owned task fixture.'
                        }
                    }
                    Write-Host "MSIX_RUNTIME_HUB_HTTP=PASS route=$($asset.route)"
                } finally {
                    $response.Dispose()
                }
            }
            foreach ($route in @('/management/owner-setup', '/management/owner-setup.mjs')) {
                $response = $http.GetAsync($origin + $route).GetAwaiter().GetResult()
                try {
                    if ([int]$response.StatusCode -ne 404) {
                        throw "Expected HTTP 404 for $route, got $([int]$response.StatusCode)."
                    }
                } finally {
                    $response.Dispose()
                }
            }
            Write-Host 'MSIX_RUNTIME_HUB_HTTP scope=HOSTED_ELEVATED normal HTTP routes stayed closed'
            $httpPassed = $true
        } finally {
            $http.Dispose()
        }
    } finally {
        try {
            if ($helper) {
                try {
                    if (($httpPassed -or !$helper.HasExited) -and
                        (!$event.Set() -or !$helper.WaitForExit(7000) -or $helper.ExitCode -ne 0)) {
                        throw 'Hub activation helper did not confirm owned HubBoot termination.'
                    }
                } finally {
                    Stop-Activation $helper
                }
            }
        } finally {
            $event.Dispose()
        }
    }
    $after = Get-UnpackagedFileObject $data
    if ($after -cne $before) { throw 'Fixture token SID, payload SHA-256, file identity or protection changed after the installed Hub read.' }
    Write-Host 'MSIX_RUNTIME_FILE_OBJECT=PASS caller=HOSTED_ELEVATED token_sid_match=true payload_sha256_match=true file_identity_match=true owner_dacl_match=true'
}

function Invoke-OneShotSmoke($app, $arguments, [int]$expectedExit = 0, [switch]$AuthorityFixture) {
    $helper = Start-Activation $app $arguments -CaptureExitReport -AuthorityFixture:$AuthorityFixture
    try {
        $report = $helper.StandardOutput.ReadToEndAsync()
        $timeoutMs = if ($AuthorityFixture) { 22000 } else { 16000 }
        if (!$helper.WaitForExit($timeoutMs)) { throw "$app activation helper timed out after $timeoutMs ms." }
        if (!$report.Wait(1000)) { throw "$app activation helper did not close its exit report." }
        $output = $report.GetAwaiter().GetResult()
        Write-Host $output.TrimEnd()
        if ($helper.ExitCode -ne $expectedExit) {
            throw "$app activation helper exited $($helper.ExitCode), expected $expectedExit."
        }
        # The helper itself also exits 1 on activation failure. Require a verified installed-process exit.
        if ($output -cnotmatch "(?m)^MSIX_RUNTIME_APP_EXIT pid=[1-9]\d* exit=$expectedExit\r?$") {
            throw "$app activation helper did not report the installed process exit $expectedExit."
        }
        if ($AuthorityFixture) {
            $exitReport = [regex]::Match($output, "(?m)^MSIX_RUNTIME_APP_EXIT pid=([1-9]\d*) exit=$expectedExit\r?$")
            if ($output -cnotmatch "(?m)^MSIX_RUNTIME_AUTHORITY_RENDEZVOUS pid=$($exitReport.Groups[1].Value)\r?$") {
                throw "$app activation helper did not release the authority fixture for the reported PID."
            }
        }
    } finally {
        Stop-Activation $helper
    }
}

function Protect-AuthorityFixture($path, [Security.AccessControl.FileSystemSecurity]$acl) {
    $user = [Security.Principal.SecurityIdentifier]::new($sid)
    $acl.SetOwner($user)
    $acl.SetAccessRuleProtection($true, $false)
    $acl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new($user, 'FullControl', 'Allow'))
    Set-Acl -LiteralPath $path -AclObject $acl
}

function Invoke-AuthoritySmoke {
    $directory = Join-Path $root.FullName 'provider-authority'
    $path = Join-Path $directory 'provider-launch.json'
    $command = '--verify-authority-fixture'
    if (Test-Path -LiteralPath $directory) { throw 'Authority fixture directory already exists.' }
    Invoke-OneShotSmoke Hub "$command anthropic" 12 -AuthorityFixture
    Invoke-OneShotSmoke Hub $command 17 -AuthorityFixture # Missing fixed authority directory.

    New-Item -ItemType Directory -Path $directory | Out-Null
    Protect-AuthorityFixture $directory ([Security.AccessControl.DirectorySecurity]::new())
    $record = @{
        schemaVersion = 1; runnerId = 'runner-fixture'; endpointId = 'endpoint:fixture'; profileId = 'profile-fixture'
        ownerSid = $sid; certificateFingerprint = ((@('AB') * 32) -join ':')
        queuePath = (Join-Path $root.FullName 'fixture-queue.sqlite'); queueId = '12345678-1234-4234-8234-123456789abc'
        grantOwnerId = 'owner:fixture'
    }
    [IO.File]::WriteAllText($path, ($record | ConvertTo-Json -Compress))
    Invoke-OneShotSmoke Hub $command 17 -AuthorityFixture # The file may not inherit its DACL.
    Protect-AuthorityFixture $path ([Security.AccessControl.FileSecurity]::new())
    Invoke-OneShotSmoke Hub $command -AuthorityFixture

    $record.queuePath = Join-Path $root.FullName 'other-queue.sqlite'
    [IO.File]::WriteAllText($path, ($record | ConvertTo-Json -Compress))
    Invoke-OneShotSmoke Hub $command 18 -AuthorityFixture # Native protection passed, but the real Hub parser rejected the queue pin.
    Write-Host 'MSIX_RUNTIME_AUTHORITY_FIXTURE=PASS caller=HOSTED_ELEVATED'
}

$failures = [Collections.Generic.List[string]]::new()
$signingPath = $trustPath = $keyName = $null
$cert = $null
$installStarted = $false
$stage = 'PREFLIGHT'
try {
    if (Get-Registration) { throw "Fixture package is already registered: $fullName." }
    Assert-Hash $unsigned $UnsignedSha
    [IO.File]::Copy($unsigned, $signed, $false)
    Assert-Hash $signed $UnsignedSha

    $stage = 'SIGN'
    $certOptions = @{
        Type = 'Custom'; Subject = $Publisher; CertStoreLocation = 'Cert:\CurrentUser\My'
        Provider = 'Microsoft Software Key Storage Provider'; KeyAlgorithm = 'RSA'; KeyUsage = 'DigitalSignature'
        KeyExportPolicy = 'NonExportable'; HashAlgorithm = 'SHA256'; NotAfter = (Get-Date).AddHours(1)
        TextExtension = @('2.5.29.37={text}1.3.6.1.5.5.7.3.3', '2.5.29.19={text}')
    }
    $cert = New-SelfSignedCertificate @certOptions
    $thumbprint = $cert.Thumbprint
    $signingPath = "Cert:\CurrentUser\My\$thumbprint"
    $key = [Security.Cryptography.X509Certificates.RSACertificateExtensions]::GetRSAPrivateKey($cert)
    try {
        $keyName = $key.Key.KeyName
        if (!$keyName -or $cert.Subject -cne $Publisher) { throw 'Unexpected fixture signing identity.' }
    } finally {
        $key.Dispose()
    }
    & $SignTool sign /fd SHA256 /s My /sha1 $thumbprint $signed
    if ($LASTEXITCODE -ne 0) { throw "SignTool sign exited $LASTEXITCODE." }
    Assert-Hash $unsigned $UnsignedSha
    $signedSha = (Get-FileHash -LiteralPath $signed -Algorithm SHA256).Hash
    if ($signedSha -ceq $UnsignedSha) { throw 'Signing did not change the copy.' }
    Write-Host "MSIX_RUNTIME_SIGN=PASS unsigned_sha256=$UnsignedSha signed_sha256=$signedSha thumbprint=$thumbprint subject=$Publisher"

    $stage = 'VERIFY'
    $candidateTrustPath = "Cert:\LocalMachine\TrustedPeople\$thumbprint"
    if (Test-Path -LiteralPath $candidateTrustPath) { throw 'Fixture thumbprint is already trusted.' }
    $publicCert = [Security.Cryptography.X509Certificates.X509Certificate2]::new($cert.RawData)
    $store = [Security.Cryptography.X509Certificates.X509Store]::new('TrustedPeople', 'LocalMachine')
    try {
        $store.Open('ReadWrite, OpenExistingOnly')
        $trustPath = $candidateTrustPath
        $store.Add($publicCert)
    } finally {
        $store.Close()
        $publicCert.Dispose()
    }
    $trusted = Get-Item -LiteralPath $trustPath
    try {
        if ($trusted.Subject -cne $Publisher -or $trusted.HasPrivateKey) { throw 'Unexpected trusted fixture certificate.' }
    } finally {
        $trusted.Dispose()
    }
    & $SignTool verify /pa /v $signed
    if ($LASTEXITCODE -ne 0) { throw "SignTool verify exited $LASTEXITCODE." }
    Assert-Hash $signed $signedSha
    Write-Host "MSIX_RUNTIME_SIGNATURE=PASS sha256=$signedSha thumbprint=$thumbprint"

    $stage = 'INSTALL'
    $installStarted = $true
    Add-AppxPackage -Path $signed
    $package = @(Get-Registration)
    if ($package.Count -ne 1 -or $package[0].Publisher -cne $Publisher -or
        $package[0].PackageFamilyName -cne $Family -or $package[0].Status -ne 'Ok' -or
        !$package[0].InstallLocation) { throw "Unexpected installed registration for $fullName." }
    $installed = Get-Item -LiteralPath $package[0].InstallLocation
    if ($installed.Name -cne $fullName -or ($installed.Attributes -band [IO.FileAttributes]::ReparsePoint)) {
        throw "Unexpected OS install root: $installed."
    }
    $installedRoot = $installed.FullName
    Assert-Hash (Join-Path $installedRoot 'HubBoot.exe') $HubSha
    Assert-Hash (Join-Path $installedRoot 'RunnerBoot.exe') $RunnerSha
    Assert-Hash (Join-Path $installedRoot 'bin\node.exe') $NodeSha
    Write-Host "MSIX_RUNTIME_INSTALL=PASS package=$fullName sha256=$signedSha"

    try {
        Invoke-HubSmoke
        Write-Host 'MSIX_RUNTIME_HUB=PASS'
    } catch {
        $failures.Add('HUB')
        Write-Warning "MSIX_RUNTIME_HUB=FAIL $($_.Exception.Message)"
    }
    try {
        if ('ACTIVATOR_CLEANUP' -in $failures) { throw 'A prior activation helper could not be stopped.' }
        if ('HUB' -in $failures) { Stop-InstalledProcesses }
        Invoke-AuthoritySmoke
    } catch {
        $failures.Add('AUTHORITY_FIXTURE')
        Write-Warning "MSIX_RUNTIME_AUTHORITY_FIXTURE=FAIL $($_.Exception.Message)"
    }
    try {
        if ('ACTIVATOR_CLEANUP' -in $failures) { throw 'A prior activation helper could not be stopped.' }
        Invoke-OneShotSmoke Runner '--help'
        Write-Host 'MSIX_RUNTIME_RUNNER_HELP=PASS evidence=exit-code'
    } catch {
        $failures.Add('RUNNER_HELP')
        Write-Warning "MSIX_RUNTIME_RUNNER_HELP=FAIL $($_.Exception.Message)"
    }
    try {
        if ('ACTIVATOR_CLEANUP' -in $failures) { throw 'A prior activation helper could not be stopped.' }
        if ('RUNNER_HELP' -in $failures) { Stop-InstalledProcesses }
        $publicFile = Join-Path $root.FullName 'fixture-public.cer'
        $keyFile = Join-Path $root.FullName 'fixture-key-placeholder.txt'
        $config = Join-Path $root.FullName 'fixture runner.json'
        [IO.File]::WriteAllBytes($publicFile, $cert.RawData)
        # fingerprint only parses the public certificate. No private credential is used.
        [IO.File]::WriteAllText($keyFile, 'synthetic key placeholder')
        $settings = @{
            url = 'https://127.0.0.1:9'; caFile = $publicFile; certFile = $publicFile; keyFile = $keyFile
            executable = (Join-Path $root.FullName 'unused.exe'); codexHome = $root.FullName
            workspaceRoot = $root.FullName; stateDir = $root.FullName
        }
        [IO.File]::WriteAllText($config, ($settings | ConvertTo-Json))
        Invoke-OneShotSmoke Runner ('"' + $config + '" fingerprint')
        Write-Host 'MSIX_RUNTIME_RUNNER_FINGERPRINT=PASS evidence=exit-code'
    } catch {
        $failures.Add('RUNNER_FINGERPRINT')
        Write-Warning "MSIX_RUNTIME_RUNNER_FINGERPRINT=FAIL $($_.Exception.Message)"
    }
    try {
        if ('ACTIVATOR_CLEANUP' -in $failures) { throw 'A prior activation helper could not be stopped.' }
        if ('RUNNER_FINGERPRINT' -in $failures) { Stop-InstalledProcesses }
        $localAppData = [Environment]::GetFolderPath('LocalApplicationData', 'DoNotVerify')
        if (!$localAppData -or (Test-Path -LiteralPath (Join-Path $localAppData 'Xpotato\hub\provider-owner-binding.json'))) {
            throw 'Expected a hosted profile without a provisioned provider owner binding.'
        }
        foreach ($arguments in @('provider-observe', 'provider-observe codex', 'provider-observe Anthropic',
                                 'provider-observe anthropic --help')) {
            Invoke-OneShotSmoke Runner $arguments 12 # RunnerBoot rejects malformed requests.
        }
        foreach ($provider in @('google-antigravity', 'anthropic')) {
            Invoke-OneShotSmoke Runner "provider-observe $provider" 1 # The real CLI refuses without authority.
            Write-Host "MSIX_RUNTIME_RUNNER_PROVIDER_OBSERVE=PASS provider=$provider evidence=installed-process-exit-1"
        }
    } catch {
        $failures.Add('RUNNER_PROVIDER_OBSERVE')
        Write-Warning "MSIX_RUNTIME_RUNNER_PROVIDER_OBSERVE=FAIL $($_.Exception.Message)"
    }
    Write-Host 'MSIX_RUNTIME_RUNNER_STDOUT=UNVERIFIED'
} catch {
    $failures.Add($stage)
    Write-Warning "MSIX_RUNTIME_$($stage)=FAIL $($_.Exception.Message)"
} finally {
    if ($installStarted) {
        Invoke-Cleanup 'PROCESS_CLEANUP' { Stop-InstalledProcesses }
        if ('PROCESS_CLEANUP' -notin $failures -and 'ACTIVATOR_CLEANUP' -notin $failures) {
            Invoke-Cleanup 'PACKAGE_CLEANUP' {
                if (Get-Registration) { Remove-AppxPackage -Package $fullName }
                if (Get-Registration) { throw "Registration remains: $fullName." }
                Write-Host "MSIX_RUNTIME_PACKAGE_REMOVED package=$fullName"
            }
        } else {
            Write-Warning 'MSIX_RUNTIME_PACKAGE_CLEANUP=BLOCKED by process cleanup'
        }
    }
    if ($trustPath) {
        Invoke-Cleanup 'TRUST_CLEANUP' {
            if (Test-Path -LiteralPath $trustPath) { Remove-Item -LiteralPath $trustPath }
            if (Test-Path -LiteralPath $trustPath) { throw "Fixture trust remains: $trustPath." }
        }
    }
    if ($cert) { $cert.Dispose() }
    if ($signingPath) {
        Invoke-Cleanup 'SIGNING_CERT_KEY_CLEANUP' {
            Remove-Item -LiteralPath $signingPath -DeleteKey
            if (Test-Path -LiteralPath $signingPath) { throw "Fixture signing certificate remains: $signingPath." }
            if (!$keyName -or [Security.Cryptography.CngKey]::Exists(
                    $keyName, [Security.Cryptography.CngProvider]::MicrosoftSoftwareKeyStorageProvider)) {
                throw 'Could not verify deletion of the owned CNG signing key.'
            }
        }
    }
}
if ($failures.Count) { throw "Runtime MSIX checkout proof failed: $($failures -join ', ')." }
Write-Host "MSIX_RUNTIME_HOSTED_SMOKE=PASS revision=$env:GITHUB_SHA package=$fullName"
