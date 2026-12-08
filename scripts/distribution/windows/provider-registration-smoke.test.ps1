#requires -Version 7.0

$ErrorActionPreference = 'Stop'
$parseErrors = $null
$path = Join-Path $PSScriptRoot 'provider-registration-smoke.ps1'
$scriptAst = [Management.Automation.Language.Parser]::ParseFile($path, [ref]$null, [ref]$parseErrors)
if ($parseErrors) { throw ($parseErrors -join [Environment]::NewLine) }

# Load only the evidence functions. The hosted setup (including ACL writes) never runs.
foreach ($name in @('Get-FixtureTrusteeRole', 'Format-FixtureAclAce', 'Write-FixtureAclEvidence')) {
    $definition = $scriptAst.Find({
        param($node)
        $node -is [Management.Automation.Language.FunctionDefinitionAst] -and $node.Name -ceq $name
    }, $false)
    if ($null -eq $definition) { throw "Missing evidence function $name" }
    . ([scriptblock]::Create($definition.Extent.Text))
}

# Synthetic ACLs use the same raw descriptor representation as the hosted diagnostic.
$fixtureOwner = 'S-1-5-21-100-200-300-1001'
$other = 'S-1-5-21-100-200-300-1002'
$descriptor = [Security.AccessControl.RawSecurityDescriptor]::new(
    "O:${fixtureOwner}D:(A;OICIIOID;GA;;;CO)(A;ID;0x001200a9;;;$other)(A;;0x4;;;$other)(A;;0x40;;;$other)")

function Assert-Evidence([string]$Actual, [string]$Expected) {
    if ($Actual -cne $Expected) { throw "Expected '$Expected', got '$Actual'" }
}

$acl = $descriptor.DiscretionaryAcl
Assert-Evidence (Format-FixtureAclAce $acl[0] $true $fixtureOwner) `
    'type=allow trustee=creator-owner origin=inherited scope=inherit-only propagation=object,container rights=generic-all'
Assert-Evidence (Format-FixtureAclAce $acl[1] $true $fixtureOwner) `
    'type=allow trustee=other origin=inherited scope=this-object propagation=none rights=read-traverse-or-synchronize'
Assert-Evidence (Format-FixtureAclAce $acl[2] $true $fixtureOwner) `
    'type=allow trustee=other origin=explicit scope=this-object propagation=none rights=add-subdirectory'
Assert-Evidence (Format-FixtureAclAce $acl[2] $false $fixtureOwner) `
    'type=allow trustee=other origin=explicit scope=this-object propagation=none rights=append-data'
Assert-Evidence (Format-FixtureAclAce $acl[3] $true $fixtureOwner) `
    'type=allow trustee=other origin=explicit scope=this-object propagation=none rights=delete-child'

$descriptor = [Security.AccessControl.RawSecurityDescriptor]::new(
    "O:${fixtureOwner}D:P(D;;0x10000;;;$other)(A;;0x000d0002;;;$other)(A;;0x00200000;;;$fixtureOwner)")
Assert-Evidence (Format-FixtureAclAce $descriptor.DiscretionaryAcl[0] $false $fixtureOwner) `
    'type=deny trustee=other origin=explicit scope=this-object propagation=none rights=delete'
Assert-Evidence (Format-FixtureAclAce $descriptor.DiscretionaryAcl[1] $false $fixtureOwner) `
    'type=allow trustee=other origin=explicit scope=this-object propagation=none rights=write-data,delete,write-dacl,write-owner'
Assert-Evidence (Format-FixtureAclAce $descriptor.DiscretionaryAcl[2] $false $fixtureOwner) `
    'type=allow trustee=fixture-owner origin=explicit scope=this-object propagation=none rights=unknown-access-bits'

# Exercise logging with a synthetic descriptor and a read failure. No filesystem ACL is read.
function Get-Acl {
    [CmdletBinding()]
    param([string]$LiteralPath)
    if ($LiteralPath -ceq 'C:\Synthetic\unreadable') { throw 'private name from diagnostic source' }
    $bytes = [byte[]]::new($descriptor.BinaryLength)
    $descriptor.GetBinaryForm($bytes, 0)
    $result = [pscustomobject]@{ Bytes = $bytes }
    $result | Add-Member ScriptMethod GetSecurityDescriptorBinaryForm { ,$this.Bytes } -PassThru
}

$lines = @(Write-FixtureAclEvidence 'C:\Synthetic\selector' 'selector' $false $fixtureOwner 6>&1)
Assert-Evidence ([string]$lines[0]) '[installed ACL] role=selector owner=fixture-owner dacl=protected effective-access=unverified'
Assert-Evidence ([string]$lines[1]) '[installed ACL] role=selector ace=0 type=deny trustee=other origin=explicit scope=this-object propagation=none rights=delete'
if ($lines.Count -ne 4 -or ($lines -join "`n") -match 'S-1-|Synthetic|1002') { throw 'Expected only redacted evidence' }
$failure = Write-FixtureAclEvidence 'C:\Synthetic\unreadable' 'profile-ancestor-1' $true $fixtureOwner 6>&1
Assert-Evidence ([string]$failure) '[installed ACL] role=profile-ancestor-1 descriptor=unavailable effective-access=unverified'

Write-Output 'Provider registration ACL diagnostic verified using synthetic descriptors.'
