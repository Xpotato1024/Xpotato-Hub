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
