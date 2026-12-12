#requires -Version 7.0

$ErrorActionPreference = 'Stop'

$path = Join-Path $PSScriptRoot 'installer-smoke.ps1'
$parseErrors = $null
$scriptAst = [System.Management.Automation.Language.Parser]::ParseFile($path, [ref]$null, [ref]$parseErrors)
if ($parseErrors) {
    throw ($parseErrors -join [Environment]::NewLine)
}

# Inspect the bootstrap call without executing any part of the smoke script.
$bootstrapCalls = $scriptAst.FindAll({
    param($node)

    $node -is [System.Management.Automation.Language.CommandAst] -and
        $node.GetCommandName() -eq 'Invoke-InstallerProcess' -and
        $node.CommandElements[1] -is [System.Management.Automation.Language.VariableExpressionAst] -and
        $node.CommandElements[1].VariablePath.UserPath -eq 'innoSetup'
}, $true)

if ($bootstrapCalls.Count -ne 1) {
    throw "Expected exactly one Inno Setup bootstrap call, found $($bootstrapCalls.Count)."
}

$argument = $bootstrapCalls[0].CommandElements[2]
$expected = '/CURRENTUSER /VERYSILENT /SUPPRESSMSGBOXES /NORESTART /PORTABLE=1 /DIR="$compilerDir" /LOG="$compilerLog"'
if ($argument -isnot [System.Management.Automation.Language.ExpandableStringExpressionAst] -or
    $argument.Value -cne $expected) {
    throw "Unexpected Inno Setup bootstrap arguments: $($argument.Extent.Text). Expected: $expected"
}

Write-Output 'Inno Setup bootstrap arguments verified without running Setup.'

$fixtureName = 'HubInstallerTest-' + [Guid]::NewGuid().ToString('N')
$fixture = [IO.Directory]::CreateDirectory((Join-Path ([IO.Path]::GetTempPath()) $fixtureName))
try {
    $setup = Join-Path $fixture.FullName 'dummy-setup.exe'
    $license = Join-Path $fixture.FullName 'LICENSE'
    $install = Join-Path $PSScriptRoot 'install.ps1'
    $repoLicense = Join-Path $PSScriptRoot '../../../LICENSE'
    $licenseText = [IO.File]::ReadAllText($repoLicense).Replace("`r`n", "`n").Replace("`r", "`n")
    [IO.File]::WriteAllBytes($setup, [byte[]]@())

    # The missing drive stops the CLI between license validation and process start.
    $missingDrive = 'HubInstallerTest' + [Guid]::NewGuid().ToString('N')
    $cliArgs = @(
        '-NoLogo', '-NoProfile', '-File', $install,
        '-SetupPath', $setup, '-LicensePath', $license,
        '-NonInteractive', '-AcceptLicense', 'Apache-2.0',
        '-LogPath', "${missingDrive}:/setup.log"
    )
    $cases = @(
        @{ Name = 'LF'; Text = $licenseText; Expected = $missingDrive }
        @{ Name = 'CRLF'; Text = $licenseText.Replace("`n", "`r`n"); Expected = $missingDrive }
        @{ Name = 'modified'; Text = $licenseText + 'modified'; Expected = 'does not match the official Apache License 2.0 text' }
    )
    $pwsh = (Get-Process -Id $PID).Path
    foreach ($case in $cases) {
        [IO.File]::WriteAllText($license, $case.Text)
        $output = & {
            # PowerShell 7.0 reports redirected native stderr as error records.
            $ErrorActionPreference = 'Continue'
            & $pwsh @cliArgs 2>&1
        } | ForEach-Object { $_.ToString() } | Out-String
        if ($LASTEXITCODE -ne 2 -or -not $output.Contains($case.Expected)) {
            throw "Unexpected CLI result for $($case.Name) license (exit ${LASTEXITCODE}): $output"
        }
    }
} finally {
    $fixture.Delete($true)
}

Write-Output 'CLI license validation verified without running Setup.'

# The native child deliberately exits nonzero in each negative fixture.
# Report standalone smoke success only after every assertion and cleanup passed.
exit 0
