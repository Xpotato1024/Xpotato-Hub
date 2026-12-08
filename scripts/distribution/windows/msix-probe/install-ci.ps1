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
$trustedPeople = 'Cert:\LocalMachine\TrustedPeople'

function Get-ProbePackage {
    Get-AppxPackage -Name $name | Where-Object { $_.Name -ceq $name }
}

function Get-OwnedProbePackage {
    Get-ProbePackage | Where-Object {
        $_.Publisher -ceq $Publisher -and $_.Version -eq [version]'0.1.0.0' -and
        $_.Architecture -eq 'X64' -and -not $_.ResourceId
    }
}

$stage = 'PREFLIGHT'
$signingPath = $trustPath = $null
$installAttempted = $false
$standardVerified = $false
try {
    $installToken = & $activator --token
    if ($LASTEXITCODE -ne 0) { throw "Install token check exited $LASTEXITCODE." }
    $installToken | Write-Host
    if (Get-ProbePackage) { throw 'The current user already has a probe package.' }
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

    $stage = 'INSTALL'
    $installAttempted = $true
    Add-AppxPackage -Path $signed
    $installed = @(Get-OwnedProbePackage)
    if ($installed.Count -ne 1 -or $installed[0].Status -ne 'Ok' -or !$installed[0].InstallLocation) {
        throw 'Expected one healthy fixture registration for the current user.'
    }
    $packageFullName = $installed[0].PackageFullName
    Write-Host "MSIX_INSTALL=PASS package=$packageFullName"

    $stage = 'ACTIVATION'
    $aumid = "$($installed[0].PackageFamilyName)!HubProbe"
    $eventName = "Local\XpotatoMsixProbe-$([guid]::NewGuid())"
    $activationOutput = & $activator $aumid $packageFullName $eventName
    $activationExit = $LASTEXITCODE
    $activationOutput | Write-Host
    if ($activationExit -ne 0) { throw "Hub activation or exit verification failed (helper exit $activationExit)." }
    Write-Host "MSIX_ACTIVATION=PASS aumid=$aumid"
    $standardVerified = $installToken -cmatch '^MSIX_INSTALL_TOKEN=STANDARD ' -and
        @($activationOutput -cmatch '^MSIX_HUB_TOKEN=STANDARD ').Count -eq 1
} catch {
    Write-Host "MSIX_${stage}=FAIL"
    throw
} finally {
    if ($standardVerified) {
        Write-Host 'MSIX_STANDARD_USER=PASS'
    } else {
        Write-Host 'MSIX_STANDARD_USER=UNVERIFIED'
    }
    try {
        if ($installAttempted) {
            Get-OwnedProbePackage | ForEach-Object { Remove-AppxPackage -Package $_.PackageFullName }
            if (Get-OwnedProbePackage) { throw 'The fixture package remains installed.' }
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
    Write-Host 'MSIX_INSTALL_AND_CERT_CLEANUP=PASS'
}
