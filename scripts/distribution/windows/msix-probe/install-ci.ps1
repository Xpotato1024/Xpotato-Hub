param(
    [Parameter(Mandatory)]
    [string]$Publisher
)

$ErrorActionPreference = 'Stop'
if ($env:GITHUB_ACTIONS -cne 'true' -or $env:GITHUB_EVENT_NAME -cne 'pull_request' -or
    $env:RUNNER_ENVIRONMENT -cne 'github-hosted' -or $env:RUNNER_OS -cne 'Windows' -or
    $env:GITHUB_RUN_ID -notmatch '^\d+$' -or $env:GITHUB_RUN_ATTEMPT -notmatch '^\d+$' -or
    $Publisher -cne "CN=Xpotato MSIX CI Fixture $env:GITHUB_RUN_ID-$env:GITHUB_RUN_ATTEMPT") {
    throw 'The signed probe requires a GitHub-hosted Windows PR runner and its synthetic publisher.'
}

$runnerTemp = (Resolve-Path -LiteralPath $env:RUNNER_TEMP).ProviderPath
$root = Get-Item -LiteralPath (Join-Path $runnerTemp "msix-probe-$env:GITHUB_RUN_ID-$env:GITHUB_RUN_ATTEMPT")
if (!$root.PSIsContainer -or $root.Parent.FullName -ne $runnerTemp -or
    ($root.Attributes -band [IO.FileAttributes]::ReparsePoint)) {
    throw "Unexpected MSIX probe temporary root: $root"
}

$name = 'Xpotato.HubRunner.ExecutionProbe'
$unsigned = Join-Path $root.FullName 'xpotato-hub-runner-probe-x64.unsigned.msix'
$signed = Join-Path $root.FullName 'xpotato-hub-runner-probe-x64.signed.msix'
$activator = Join-Path $root.FullName 'ActivateHubProbe.exe'
$childScript = Join-Path $root.FullName 'install-standard-user.ps1'
$childLog = Join-Path $root.FullName 'standard-user.log'
$trustedPeople = 'Cert:\LocalMachine\TrustedPeople'

function Grant-FixtureAccess($path, [Security.AccessControl.FileSystemRights]$rights) {
    $acl = Get-Acl -LiteralPath $path
    $acl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new($fixture.SID, $rights, 'Allow'))
    Set-Acl -LiteralPath $path -AclObject $acl
}

function Get-OwnedProbePackage($sid) {
    Get-AppxPackage -User $sid -Name $name | Where-Object {
        $_.Name -ceq $name -and $_.Publisher -ceq $Publisher -and
        $_.Version -eq [version]'0.1.0.0' -and $_.Architecture -eq 'X64' -and -not $_.ResourceId
    }
}

function Remove-FixtureProfileAndPackage($sid, [bool]$checkPackage) {
    $query = @{ ClassName = 'Win32_UserProfile'; Filter = "SID='$sid'"; OperationTimeoutSec = 10 }
    $profile = Get-CimInstance @query
    if ($checkPackage) {
        foreach ($package in Get-OwnedProbePackage $sid) {
            Remove-AppxPackage -User $sid -Package $package.PackageFullName
        }
        if (Get-OwnedProbePackage $sid) { throw "Fixture package remains registered for $sid." }
    }
    if (!$profile) { return }

    $profilePath = $profile.LocalPath
    $deadline = [DateTime]::UtcNow.AddSeconds(12)
    while ($profile.Loaded -and [DateTime]::UtcNow -lt $deadline) {
        Start-Sleep -Milliseconds 500
        $profile = Get-CimInstance @query
    }
    if ($profile.Special -or $profile.Loaded) { throw "Cannot remove fixture profile $sid at $($profile.LocalPath)." }
    if ($profile) { Remove-CimInstance -InputObject $profile -OperationTimeoutSec 10 }
    if ((Get-CimInstance @query) -or (Test-Path -LiteralPath $profilePath)) {
        throw "Fixture profile $sid remains at $profilePath."
    }
}

$stage = 'PREFLIGHT'
$signingPath = $trustPath = $null
$fixture = $password = $child = $null
$executionVerified = $false
try {
    if (Test-Path -LiteralPath $signed) { throw 'The signed output path already exists.' }
    $sdkBin = Join-Path ${env:ProgramFiles(x86)} 'Windows Kits\10\bin'
    $signTool = Get-ChildItem -LiteralPath $sdkBin -Directory |
        Where-Object { $_.Name -match '^10\.0\.\d+\.\d+$' } |
        Sort-Object { [version]$_.Name } -Descending |
        ForEach-Object { Join-Path $_.FullName 'x64\SignTool.exe' } |
        Where-Object { Test-Path -LiteralPath $_ -PathType Leaf } |
        Select-Object -First 1
    if (!$signTool) { throw 'Windows SDK x64 SignTool.exe was not found.' }
    [IO.File]::Copy($unsigned, $signed, $false)

    $stage = 'SIGN'
    $cert = New-SelfSignedCertificate -Type Custom -Subject $Publisher -CertStoreLocation Cert:\CurrentUser\My `
        -KeyUsage DigitalSignature -KeyExportPolicy NonExportable -HashAlgorithm SHA256 `
        -NotAfter (Get-Date).AddHours(1) -TextExtension @('2.5.29.37={text}1.3.6.1.5.5.7.3.3', '2.5.29.19={text}')
    $fingerprint = $cert.Thumbprint
    $signingPath = "Cert:\CurrentUser\My\$fingerprint"
    if ($cert.Subject -cne $Publisher) { throw "Unexpected fixture certificate subject: $($cert.Subject)" }
    & $signTool sign /fd SHA256 /s My /sha1 $fingerprint $signed
    if ($LASTEXITCODE -ne 0) { throw "SignTool sign exited $LASTEXITCODE." }
    Write-Host "MSIX_SIGN=PASS thumbprint=$fingerprint"

    $stage = 'TRUST'
    $candidateTrustPath = Join-Path $trustedPeople $fingerprint
    if (Test-Path -LiteralPath $candidateTrustPath) { throw 'Fixture thumbprint is already trusted.' }
    # Re-create from public DER so the machine store receives no private key.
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
    if (!(Test-Path -LiteralPath $trustPath)) { throw "Fixture trust is missing: $trustPath" }

    $stage = 'VERIFY'
    & $signTool verify /pa /v $signed
    if ($LASTEXITCODE -ne 0) { throw "SignTool verify exited $LASTEXITCODE." }
    Write-Host "MSIX_VERIFY=PASS thumbprint=$fingerprint"

    $stage = 'FIXTURE_ACCOUNT'
    $fixtureName = 'msixp-' + [guid]::NewGuid().ToString('N').Substring(0, 14)
    $password = ConvertTo-SecureString ('Aa!9' + [guid]::NewGuid().ToString('N')) -AsPlainText -Force
    $fixture = New-LocalUser -Name $fixtureName -Password $password -Description 'GitHub Actions MSIX probe fixture'
    $users = [Security.Principal.SecurityIdentifier]::new('S-1-5-32-545')
    if ($fixture.SID -notin (Get-LocalGroupMember -SID $users).SID) {
        Add-LocalGroupMember -SID $users -Member $fixture
    }
    $administrators = [Security.Principal.SecurityIdentifier]::new('S-1-5-32-544')
    if ($fixture.SID -in (Get-LocalGroupMember -SID $administrators).SID) {
        throw "The synthetic account $($fixture.SID) belongs to Administrators."
    }
    Write-Host "MSIX_FIXTURE_ACCOUNT=CREATED sid=$($fixture.SID)"

    $stage = 'FIXTURE_ACCESS'
    [IO.File]::Copy((Join-Path $PSScriptRoot 'install-standard-user.ps1'), $childScript, $false)
    New-Item -ItemType File -Path $childLog | Out-Null
    Grant-FixtureAccess $root.FullName Traverse
    foreach ($path in $unsigned, $signed) { Grant-FixtureAccess $path Read }
    foreach ($path in $activator, $childScript) { Grant-FixtureAccess $path ReadAndExecute }
    Grant-FixtureAccess $childLog 'Read, Write'

    $stage = 'FIXTURE_LOGON'
    # ProcessStartInfo uses CreateProcessWithLogonW with LOGON_WITH_PROFILE.
    # Leave the environment unset so the process receives the fixture's environment.
    $start = [Diagnostics.ProcessStartInfo]::new()
    $start.FileName = Join-Path $PSHOME 'powershell.exe'
    $start.Arguments = "-NoLogo -NoProfile -NonInteractive -File `"$childScript`" -FixtureSid $($fixture.SID) -Publisher `"$Publisher`""
    $start.WorkingDirectory = $env:SystemRoot
    $start.UseShellExecute = $false
    $start.Domain = $env:COMPUTERNAME
    $start.UserName = $fixture.Name
    $start.Password = $password
    $start.LoadUserProfile = $true
    $child = [Diagnostics.Process]::Start($start)
    $password.Dispose()
    $password = $null

    $stage = 'FIXTURE_EXECUTION'
    Write-Host "MSIX_FIXTURE_PROCESS=STARTED pid=$($child.Id) session=$($child.SessionId)"
    $exited = $child.WaitForExit(75000)
    $log = @(Get-Content -LiteralPath $childLog)
    $log | Write-Host
    if (!$exited) { throw 'Standard-user process exceeded 75 seconds. See its last MSIX_STAGE record above.' }
    if ($child.ExitCode -ne 0 -or 'MSIX_FIXTURE_EXECUTION=PASS' -cnotin $log) {
        throw ('Standard-user process exited {0} (0x{0:X8}). See its stage records above.' -f $child.ExitCode)
    }
    $executionVerified = $true
} catch {
    Write-Host "MSIX_${stage}=FAIL"
    $cause = $_.Exception.GetBaseException()
    if ($cause -is [ComponentModel.Win32Exception]) {
        Write-Host "MSIX_WIN32_ERROR=$($cause.NativeErrorCode) $($cause.Message)"
    }
    Write-Host ($_ | Out-String)
    throw
} finally {
    if ($password) { $password.Dispose() }
    try {
        if ($fixture) {
            $sid = $fixture.SID.Value
            try {
                if ($child) {
                    try {
                        if (!$child.HasExited) {
                            $child.Kill()
                            if (!$child.WaitForExit(5000)) { throw "Fixture process $($child.Id) did not stop." }
                        }
                    } finally {
                        $child.Dispose()
                    }
                }
                if ($child -and !$executionVerified) {
                    # Activation may have been brokered, so ancestry alone is insufficient.
                    $filter = "Name='ActivateHubProbe.exe' OR Name='HubProbe.exe' OR Name='RunnerProbe.exe'"
                    foreach ($probe in Get-CimInstance Win32_Process -Filter $filter -OperationTimeoutSec 10) {
                        $owner = Invoke-CimMethod -InputObject $probe -MethodName GetOwnerSid -OperationTimeoutSec 10
                        if ($owner.Sid -ceq $sid) {
                            $result = Invoke-CimMethod -InputObject $probe -MethodName Terminate -OperationTimeoutSec 10
                            if ($result.ReturnValue -ne 0) { throw "Fixture process $($probe.ProcessId) did not stop ($($result.ReturnValue))." }
                        }
                    }
                }
            } finally {
                try {
                    Remove-FixtureProfileAndPackage $sid ($null -ne $child)
                } finally {
                    Remove-LocalUser -SID $fixture.SID
                    if ((Get-LocalUser).SID -contains $fixture.SID) { throw "Fixture account $sid remains." }
                }
            }
            Write-Host 'MSIX_FIXTURE_CLEANUP=PASS'
        }
    } finally {
        try {
            if ($trustPath -and (Test-Path -LiteralPath $trustPath)) {
                Remove-Item -LiteralPath $trustPath
                if (Test-Path -LiteralPath $trustPath) { throw "Fixture trust remains: $trustPath" }
            }
        } finally {
            if ($signingPath) {
                Remove-Item -LiteralPath $signingPath -DeleteKey
                if (Test-Path -LiteralPath $signingPath) { throw "Fixture signing certificate remains: $signingPath" }
            }
        }
    }
    Write-Host 'MSIX_CERT_CLEANUP=PASS'
}
