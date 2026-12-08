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

function Invoke-ProbeActivator([string[]]$Arguments) {
    # Record native stderr alongside stdout and use the native exit code as the gate.
    $ErrorActionPreference = 'Continue'
    $output = & $activator @Arguments 2>&1
    $status = $LASTEXITCODE
    foreach ($line in $output) { Write-ProbeLog $line }
    if ($status -ne 0 -or $null -eq $status) { throw "Native helper failed (exit $status)." }
}

$stage = 'PREFLIGHT'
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
    Invoke-ProbeActivator -Arguments @('--token', $FixtureSid, "$PID")
    $stream = [IO.File]::OpenRead($unsigned)
    $stream.Dispose()
    if (Get-AppxPackage -Name $name) { throw 'The fresh fixture already has a probe registration.' }

    $stage = 'INSTALL'
    Write-ProbeLog "MSIX_STAGE=$stage"
    Add-AppxPackage -Path $signed
    $installed = @(Get-AppxPackage -Name $name | Where-Object {
        $_.Name -ceq $name -and $_.Publisher -ceq $Publisher -and
        $_.Version -eq [version]'0.1.0.0' -and $_.Architecture -eq 'X64' -and -not $_.ResourceId
    })
    if ($installed.Count -ne 1 -or $installed[0].Status -ne 'Ok' -or !$installed[0].InstallLocation) {
        throw 'Expected one healthy fixture registration for the standard user.'
    }
    $package = $installed[0]
    Write-ProbeLog "MSIX_INSTALL=PASS sid=$FixtureSid package=$($package.PackageFullName)"

    $stage = 'ACTIVATION'
    Write-ProbeLog "MSIX_STAGE=$stage"
    $aumid = "$($package.PackageFamilyName)!HubProbe"
    $eventName = "Local\XpotatoMsixProbe-$([guid]::NewGuid())"
    Invoke-ProbeActivator -Arguments @($aumid, $package.PackageFullName, $eventName, $FixtureSid)
    Write-ProbeLog "MSIX_ACTIVATION=PASS sid=$FixtureSid aumid=$aumid"
    Write-ProbeLog 'MSIX_FIXTURE_EXECUTION=PASS'
} catch {
    Write-ProbeLog "MSIX_STANDARD_${stage}=FAIL"
    Write-ProbeLog ($_ | Out-String)
    exit 1
}
