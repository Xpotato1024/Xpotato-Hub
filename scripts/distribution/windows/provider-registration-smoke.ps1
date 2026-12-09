[CmdletBinding()]
param(
    [Parameter(Mandatory)] [string]$BuildRoot,
    [switch]$OutsideKnownFolderOnly
)

$ErrorActionPreference = 'Stop'
if (-not $IsWindows -or $env:GITHUB_ACTIONS -cne 'true' -or $env:RUNNER_OS -cne 'Windows' -or
    $env:HUB_PROVIDER_REGISTRATION_CI -cne 'github-hosted') {
    throw 'Provider registration setup requires the disposable GitHub-hosted Windows installer job.'
}

function Get-FixtureAttributes([string]$Path) {
    try { [IO.File]::GetAttributes($Path) }
    catch [IO.FileNotFoundException], [IO.DirectoryNotFoundException] { $null }
}

function Assert-PlainDirectoryChain([string]$Path) {
    for ($entry = $Path; $entry; $entry = [IO.Path]::GetDirectoryName($entry)) {
        $attributes = Get-FixtureAttributes $entry
        if ($null -eq $attributes -or -not ($attributes -band [IO.FileAttributes]::Directory) -or
            ($attributes -band [IO.FileAttributes]::ReparsePoint)) {
            throw "Expected a plain existing directory: $entry"
        }
    }
}

function Assert-FixtureAbsent([string]$Path) {
    if ($null -ne (Get-FixtureAttributes $Path)) { throw "Fixture target already exists: $Path" }
}

function New-FixtureDirectory([string]$Path) {
    Assert-FixtureAbsent $Path
    New-Item -ItemType Directory -Path $Path | Out-Null
    $owned.Add($Path)
}

function Write-FixtureFile([string]$Path, [byte[]]$Bytes) {
    $stream = [IO.File]::Open($Path, [IO.FileMode]::CreateNew, [IO.FileAccess]::Write)
    $owned.Add($Path)
    try { $stream.Write($Bytes, 0, $Bytes.Length) } finally { $stream.Dispose() }
}

function Protect-Fixture([string]$Path, [switch]$Directory) {
    $acl = if ($Directory) { [Security.AccessControl.DirectorySecurity]::new() }
           else { [Security.AccessControl.FileSecurity]::new() }
    $acl.SetOwner($sid)
    $acl.SetAccessRuleProtection($true, $false)
    $acl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new($sid, 'FullControl', 'Allow'))
    Set-Acl -LiteralPath $Path -AclObject $acl
}

function Get-FixtureTrusteeRole([string]$Value, [string]$OwnerSid) {
    if ($Value -ceq $OwnerSid) { return 'fixture-owner' }
    switch -CaseSensitive ($Value) {
        'S-1-5-18' { 'system' }
        'S-1-5-32-544' { 'administrators' }
        'S-1-3-0' { 'creator-owner' }
        'S-1-3-4' { 'owner-rights' }
        default { 'other' }
    }
}

function Format-FixtureAclAce($Ace, [bool]$Directory, [string]$OwnerSid) {
    $flags = [int]$Ace.AceFlags
    if ($Ace -isnot [Security.AccessControl.CommonAce] -or $Ace.IsCallback -or
        $null -eq $Ace.SecurityIdentifier -or $Ace.OpaqueLength -ne 0 -or
        ($flags -band 0x1f) -ne $flags) { return 'type=unsupported' }
    $type = switch ($Ace.AceType) {
        'AccessAllowed' { 'allow' }
        'AccessDenied' { 'deny' }
        default { 'unsupported' }
    }
    $origin = if ($flags -band 0x10) { 'inherited' } else { 'explicit' }
    $scope = if ($flags -band 0x08) { 'inherit-only' } else { 'this-object' }
    $propagation = @(
        if ($flags -band 0x01) { 'object' }
        if ($flags -band 0x02) { 'container' }
        if ($flags -band 0x04) { 'no-propagate' }
    )
    if (-not $propagation) { $propagation = 'none' }

    $mask = $Ace.AccessMask
    $rights = @(
        if ($mask -band 0x001200a9) { 'read-traverse-or-synchronize' }
        if ($mask -band 0x02) { if ($Directory) { 'add-file' } else { 'write-data' } }
        if ($mask -band 0x04) { if ($Directory) { 'add-subdirectory' } else { 'append-data' } }
        if ($mask -band 0x110) { 'write-attributes-or-ea' }
        if ($mask -band 0x40) { 'delete-child' }
        if ($mask -band 0x10000) { 'delete' }
        if ($mask -band 0x40000) { 'write-dacl' }
        if ($mask -band 0x80000) { 'write-owner' }
        if ($mask -band 0x80000000) { 'generic-read' }
        if ($mask -band 0x40000000) { 'generic-write' }
        if ($mask -band 0x20000000) { 'generic-execute' }
        if ($mask -band 0x10000000) { 'generic-all' }
        if ($mask -band (-bnot 0xf01f01ff)) { 'unknown-access-bits' }
        if ($mask -eq 0) { 'zero-mask' }
    )
    $trustee = Get-FixtureTrusteeRole $Ace.SecurityIdentifier.Value $OwnerSid
    "type=$type trustee=$trustee origin=$origin scope=$scope propagation=$($propagation -join ',') rights=$($rights -join ',')"
}

function Write-FixtureAclEvidence([string]$Path, [string]$Role, [bool]$Directory, [string]$OwnerSid) {
    # Descriptor evidence only. No token-based access check or ACL change is performed.
    $label = "[installed ACL] role=$Role"
    try {
        $acl = Get-Acl -LiteralPath $Path -ErrorAction Stop
        $raw = [Security.AccessControl.RawSecurityDescriptor]::new($acl.GetSecurityDescriptorBinaryForm(), 0)
        if ($null -eq $raw.Owner -or $null -eq $raw.DiscretionaryAcl) { throw 'Missing owner or DACL' }
        $owner = Get-FixtureTrusteeRole $raw.Owner.Value $OwnerSid
        $dacl = if ($raw.ControlFlags -band [Security.AccessControl.ControlFlags]::DiscretionaryAclProtected) {
            'protected'
        } else { 'unprotected' }
        Write-Host "$label owner=$owner dacl=$dacl effective-access=unverified"
        $limit = [Math]::Min(64, $raw.DiscretionaryAcl.Count)
        for ($index = 0; $index -lt $limit; $index++) {
            $ace = Format-FixtureAclAce $raw.DiscretionaryAcl[$index] $Directory $OwnerSid
            Write-Host "$label ace=$index $ace"
        }
        if ($raw.DiscretionaryAcl.Count -gt $limit) { Write-Host "$label ace-output=truncated" }
    } catch {
        Write-Host "$label descriptor=unavailable effective-access=unverified"
    }
}

function Write-FixtureDiagnostic([string]$Phase, [string]$Stream, [string]$Output) {
    if ([string]::IsNullOrWhiteSpace($Output)) { return }
    # Only the isolated fixture's output reaches this function. Remove even its
    # ephemeral PEM material, invitation tokens and operator keys before truncation.
    $safe = $Output -creplace '(?s)-----BEGIN [A-Z0-9 ]+-----.*?(?:-----END [A-Z0-9 ]+-----|\z)', '[fixture PEM omitted]'
    $safe = $safe -creplace '(?<![A-Za-z0-9_-])(?:[A-Fa-f0-9]{64}|[A-Za-z0-9_-]{43})(?![A-Za-z0-9_-])', '[fixture value omitted]'
    $safe = $safe -replace '::', ': :' -replace '##\[', '# #['
    $lines = $safe.TrimEnd() -split '\r?\n'
    $budget = 4096
    foreach ($line in $lines) {
        $plain = $line -replace '[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]', ' '
        $message = "[$Phase $Stream] $plain"
        if ($message.Length -ge $budget) {
            Write-Host $message.Substring(0, $budget)
            Write-Host "[$Phase $Stream] Output truncated."
            return
        }
        Write-Host $message
        $budget -= $message.Length + 1
    }
}

function Invoke-FixtureNode([string]$Phase, [string[]]$Arguments, [hashtable]$Variables = @{}) {
    Write-Host "[$Phase] Starting fixture Node process."
    $start = [Diagnostics.ProcessStartInfo]::new($node)
    $start.UseShellExecute = $false
    $start.CreateNoWindow = $true
    $start.RedirectStandardInput = $true
    $start.RedirectStandardOutput = $true
    $start.RedirectStandardError = $true
    $start.StandardOutputEncoding = [Text.Encoding]::UTF8
    $start.StandardErrorEncoding = [Text.Encoding]::UTF8
    $start.WorkingDirectory = $scratch
    foreach ($argument in $Arguments) { $start.ArgumentList.Add($argument) }
    $start.Environment.Clear()
    $start.Environment['SystemRoot'] = $env:SystemRoot
    $start.Environment['TEMP'] = $scratch
    $start.Environment['TMP'] = $scratch
    $start.Environment['PATH'] = ''
    foreach ($key in $Variables.Keys) { $start.Environment[$key] = $Variables[$key] }
    $process = [Diagnostics.Process]::Start($start)
    try {
        $stdout = $process.StandardOutput.ReadToEndAsync()
        $stderr = $process.StandardError.ReadToEndAsync()
        $process.StandardInput.Close()
        $process.WaitForExit()
        $out = $stdout.GetAwaiter().GetResult()
        $err = $stderr.GetAwaiter().GetResult()
        if ($process.ExitCode -ne 0) {
            Write-FixtureDiagnostic $Phase 'stderr' $err
            Write-FixtureDiagnostic $Phase 'stdout' $out
            if ([string]::IsNullOrWhiteSpace($out) -and [string]::IsNullOrWhiteSpace($err)) {
                Write-Host "[$Phase] Fixture Node process produced no diagnostic output."
            }
            throw "[$Phase] Fixture Node process failed (exit $($process.ExitCode))."
        }
        if ($Phase -ceq 'installed' -and
            $out -cmatch '(?m)^\[installed-default\] Passed loopback Web checks for /project/ and /management\.\r?$') {
            Write-Host ($Matches[0].TrimEnd())
        }
        Write-Host "[$Phase] Passed."
    } finally {
        $process.Dispose()
    }
}

if ($env:RUNNER_TEMP -notmatch '^[A-Za-z]:\\' -or $BuildRoot -notmatch '^[A-Za-z]:\\') {
    throw 'BuildRoot and RUNNER_TEMP must be absolute local paths.'
}
$BuildRoot = [IO.Path]::GetFullPath($BuildRoot)
$runnerTemp = [IO.Path]::TrimEndingDirectorySeparator([IO.Path]::GetFullPath($env:RUNNER_TEMP))
if ([IO.Path]::GetDirectoryName($BuildRoot) -ine $runnerTemp -or
    [IO.Path]::GetFileName($BuildRoot) -cnotmatch '^hub-installer-[0-9a-f]{32}$') {
    throw 'Use the installer build root created by this job under RUNNER_TEMP.'
}
Assert-PlainDirectoryChain $BuildRoot
$node = Join-Path $BuildRoot 'node-v26.14.0-win-x64\node.exe'
$stockHub = Join-Path $BuildRoot 'setup output\xpotato-hub.exe'
# Resolve native tools in the job environment before starting isolated children.
$git = (Get-Command git.exe -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1).Source
if (-not $git) {
    $git = Join-Path ([Environment]::GetFolderPath('ProgramFiles')) 'Git\cmd\git.exe'
}
foreach ($binary in @($node, $stockHub, $git)) {
    if (-not (Test-Path -LiteralPath $binary -PathType Leaf)) { throw "Missing existing installer CI tool: $binary" }
}
$openssl = (Get-Command openssl.exe -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1).Source
if (-not $openssl) {
    $gitDirectory = Split-Path -LiteralPath $git
    $openssl = @(
        Join-Path $gitDirectory 'openssl.exe'
        [IO.Path]::GetFullPath('..\mingw64\bin\openssl.exe', $gitDirectory)
    ) | Where-Object { Test-Path -LiteralPath $_ -PathType Leaf } | Select-Object -First 1
}
if (-not $openssl) { throw 'Missing existing installer CI tool: openssl.exe (job PATH or Git installation).' }

$owned = [Collections.Generic.List[string]]::new()
$scratch = Join-Path $BuildRoot "provider-registration-$([guid]::NewGuid().ToString('N'))"
$fixtureFailed = $false
try {
    New-FixtureDirectory $scratch
    $runnerExe = Join-Path $scratch 'xpotato-runner.exe'
    $owned.Add($runnerExe) # Only this build writes to the newly created scratch directory.
    Invoke-FixtureNode 'runner-sea-build' @((Join-Path $PSScriptRoot '..\runner\build.mjs'), $scratch)
    $testArguments = @('--test', '--test-reporter=spec', '--test-name-pattern', '^Stock Windows Hub and Runner SEA diagnose live provider registration$',
        (Join-Path $PSScriptRoot '..\registered-review.test.mjs'))
    $variables = @{
        HUB_PROVIDER_REGISTRATION_CI = 'github-hosted'
        HUB_PROVIDER_SEA_CASE = 'outside-known-folder'
        HUB_PROVIDER_SEA_SCRATCH = $scratch
        HUB_SEA_TEST_EXE = $stockHub
        RUNNER_SEA_TEST_EXE = $runnerExe
        HUB_GIT_TEST_EXE = $git
        HUB_OPENSSL_TEST_EXE = $openssl
    }
    Invoke-FixtureNode 'outside-known-folder' $testArguments $variables
    Write-Host 'Stock Hub outside the known folder rejected the registration-status route.'
    if ($OutsideKnownFolderOnly) {
        Write-Host 'Installed registration was not tested in outside-known-folder-only mode.'
        return
    }

    Write-Host '[installed-setup] Preparing the synthetic installed fixture.'
    $localAppData = [Environment]::GetFolderPath('LocalApplicationData', 'DoNotVerify')
    if ($localAppData -notmatch '^[A-Za-z]:\\' -or [IO.Path]::GetFullPath($localAppData) -cne $localAppData -or
        [IO.DriveInfo]::new([IO.Path]::GetPathRoot($localAppData)).DriveType -ne [IO.DriveType]::Fixed) {
        throw 'The runner known folder must be a canonical path on a fixed local volume.'
    }
    Assert-PlainDirectoryChain $localAppData
    $xpotato = Join-Path $localAppData 'Xpotato'
    $hub = Join-Path $xpotato 'hub'
    $data = Join-Path $xpotato 'data'
    $hubData = Join-Path $data 'hub'
    if ($null -ne (Get-FixtureAttributes $xpotato)) { Assert-PlainDirectoryChain $xpotato }
    if ($null -ne (Get-FixtureAttributes $data)) { Assert-PlainDirectoryChain $data }
    Assert-FixtureAbsent $hub
    Assert-FixtureAbsent $hubData
    foreach ($parent in @($xpotato, $data)) {
        if ($null -eq (Get-FixtureAttributes $parent)) { New-FixtureDirectory $parent }
    }
    $identity = [Security.Principal.WindowsIdentity]::GetCurrent()
    try { $sid = $identity.User } finally { $identity.Dispose() }
    New-FixtureDirectory $hub
    Protect-Fixture $hub -Directory
    New-FixtureDirectory $hubData
    $installedHub = Join-Path $hub 'xpotato-hub.exe'
    Write-FixtureFile $installedHub ([IO.File]::ReadAllBytes($stockHub))
    $binding = Join-Path $hub 'provider-owner-binding.json'
    Write-FixtureFile $binding ([Text.Encoding]::UTF8.GetBytes('{"schemaVersion":1,"runnerId":"correction-fixture","endpointId":"fixture-device","profileId":"fixture-profile"}'))
    Protect-Fixture $binding
    $ledger = '{"schemaVersion":1,"revision":1,"seededAt":"2026-01-01T00:00:00.000Z","updatedAt":"2026-01-01T00:00:00.000Z","sourceNote":"provider-registration-sea-fixture","sourceThread":null,"tasks":[],"history":[]}'
    Write-FixtureFile (Join-Path $hubData 'tasks.json') ([Text.Encoding]::UTF8.GetBytes($ledger))
    $variables.HUB_PROVIDER_SEA_CASE = 'installed'
    $variables.HUB_PROVIDER_SEA_INSTALLED_EXE = $installedHub
    try {
        Invoke-FixtureNode 'installed' $testArguments $variables
    } catch {
        Write-FixtureAclEvidence $binding 'selector' $false $sid.Value
        Write-FixtureAclEvidence $hub 'hub-directory' $true $sid.Value
        Write-FixtureAclEvidence $xpotato 'application-parent' $true $sid.Value
        $depth = 0
        for ($entry = $localAppData; $entry; $entry = [IO.Path]::GetDirectoryName($entry)) {
            $role = if ($depth -eq 0) { 'local-app-data' }
                    elseif ($entry -eq [IO.Path]::GetPathRoot($entry)) { 'volume-root' }
                    else { "profile-ancestor-$depth" }
            Write-FixtureAclEvidence $entry $role $true $sid.Value
            $depth++
        }
        throw
    }
} catch {
    $fixtureFailed = $true
    throw
} finally {
    $failures = @()
    for ($index = $owned.Count - 1; $index -ge 0; $index--) {
        $path = $owned[$index]
        try {
            $attributes = Get-FixtureAttributes $path
            if ($null -eq $attributes) { continue }
            Assert-PlainDirectoryChain ([IO.Path]::GetDirectoryName($path))
            if ($attributes -band [IO.FileAttributes]::ReparsePoint) { throw 'Unexpected reparse point' }
            if ($attributes -band [IO.FileAttributes]::Directory) { [IO.Directory]::Delete($path, $false) }
            else { [IO.File]::Delete($path) }
        } catch { $failures += "$path ($($_.Exception.Message))" }
    }
    if ($failures.Count) {
        $message = "[cleanup] Fixture cleanup failed: $($failures -join ', ')"
        if (-not $fixtureFailed) { throw $message }
        Write-Warning $message -WarningAction Continue
    }
}
