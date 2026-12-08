param(
    [Parameter(Mandatory)]
    [ValidatePattern('^S-1-5-21-\d+-\d+-\d+-\d+$')]
    [string]$FixtureSid,
    [Parameter(Mandatory)]
    [ValidatePattern('^CN=Xpotato MSIX CI Fixture \d+-\d+$')]
    [string]$Publisher
)

$ErrorActionPreference = 'Stop'
$name = 'Xpotato.HubRunner.ExecutionProbe'
$signed = Join-Path $PSScriptRoot 'xpotato-hub-runner-probe-x64.signed.msix'
$unsigned = Join-Path $PSScriptRoot 'xpotato-hub-runner-probe-x64.unsigned.msix'
$activator = Join-Path $PSScriptRoot 'ActivateHubProbe.exe'
$log = Join-Path $PSScriptRoot 'standard-user.log'
$runInstance = $Publisher.Substring('CN=Xpotato MSIX CI Fixture '.Length)
if ((Split-Path -Leaf $PSScriptRoot) -cne "msix-probe-$runInstance" -or
    !(Test-Path -LiteralPath $log -PathType Leaf)) {
    throw 'This script requires the staged GitHub-hosted Windows probe fixture.'
}

function Write-ProbeLog($message) {
    [IO.File]::AppendAllText($log, "$message`r`n")
}

function Assert-StandardToken {
    # Record native stderr alongside stdout and use the native exit code as the gate.
    $ErrorActionPreference = 'Continue'
    $output = & $activator --token $FixtureSid "$PID" 2>&1
    $status = $LASTEXITCODE
    foreach ($line in $output) { Write-ProbeLog $line }
    if ($status -ne 0 -or $null -eq $status) { throw "Native helper failed (exit $status)." }
}

function Get-OwnedProbePackage {
    Get-AppxPackage -Name $name | Where-Object {
        $_.Name -ceq $name -and $_.Publisher -ceq $Publisher -and
        $_.Version -eq [version]'0.1.0.0' -and $_.Architecture -eq 'X64' -and -not $_.ResourceId
    }
}

$stage = 'PREFLIGHT'
$status = 0
$installAttempted = $false
$fullName = $null
try {
    Write-ProbeLog "MSIX_STAGE=$stage"
    $identity = [Security.Principal.WindowsIdentity]::GetCurrent()
    try {
        if ($identity.User.Value -cne $FixtureSid -or $identity.Name -cnotmatch '\\msixp-[0-9a-f]{14}$' -or
            !(Test-Path -LiteralPath "Registry::HKEY_USERS\$FixtureSid")) {
            throw 'The expected synthetic account and loaded profile are required.'
        }
    } finally {
        $identity.Dispose()
    }
    Assert-StandardToken
    $stream = [IO.File]::OpenRead($unsigned)
    $stream.Dispose()
    if (Get-AppxPackage -Name $name) { throw 'The fresh fixture already has a probe registration.' }

    $stage = 'INSTALL'
    Write-ProbeLog "MSIX_STAGE=$stage"
    # Deployment can register the package before reporting an error.
    $installAttempted = $true
    Add-AppxPackage -Path $signed
    $installed = @(Get-OwnedProbePackage)
    if ($installed.Count -ne 1 -or $installed[0].Status -ne 'Ok' -or
        !$installed[0].InstallLocation -or !$installed[0].PackageFullName) {
        throw 'Expected one healthy fixture registration for the standard user.'
    }
    $fullName = $installed[0].PackageFullName
    Write-ProbeLog "MSIX_INSTALL=PASS sid=$FixtureSid package=$fullName"
} catch {
    $status = 1
    Write-ProbeLog "MSIX_STANDARD_${stage}=FAIL"
    Write-ProbeLog ($_ | Out-String)
} finally {
    if ($installAttempted) {
        try {
            Write-ProbeLog 'MSIX_STAGE=PACKAGE_CLEANUP'
            if (!(Test-Path -LiteralPath "Registry::HKEY_USERS\$FixtureSid")) {
                throw 'The fixture profile must still be loaded for current-user package cleanup.'
            }
            if (!$fullName) {
                $owned = @(Get-OwnedProbePackage)
                if ($owned.Count -gt 1 -or ($owned.Count -eq 1 -and !$owned[0].PackageFullName)) {
                    throw 'Cannot identify a unique fixture package to remove.'
                }
                if ($owned.Count -eq 1) { $fullName = $owned[0].PackageFullName }
            }
            if ($fullName) { Remove-AppxPackage -Package $fullName }
            if (Get-OwnedProbePackage) { throw "Fixture package remains registered for $FixtureSid." }
            if ($fullName) {
                Write-ProbeLog "MSIX_PACKAGE_CLEANUP=PASS sid=$FixtureSid package=$fullName"
            } else {
                Write-ProbeLog "MSIX_PACKAGE_CLEANUP=ABSENT sid=$FixtureSid"
            }
        } catch {
            $status = 1
            Write-ProbeLog 'MSIX_PACKAGE_CLEANUP=FAIL'
            Write-ProbeLog ($_ | Out-String)
        }
    }
}
exit $status
