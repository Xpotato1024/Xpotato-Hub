#requires -Version 7.4
[CmdletBinding()]
param([Parameter(Mandatory)][string]$NodePath, [switch]$Keep)

$ErrorActionPreference = 'Stop'
$PSNativeCommandUseErrorActionPreference = $true
Set-StrictMode -Version Latest

if (!$IsWindows -or $env:GITHUB_ACTIONS -cne 'true' -or $env:RUNNER_OS -cne 'Windows' -or
    $env:RUNNER_ENVIRONMENT -cne 'github-hosted' -or
    $env:GITHUB_EVENT_NAME -cne 'pull_request' -or $env:GITHUB_SHA -cnotmatch '^[a-f0-9]{40}$' -or
    $env:GITHUB_RUN_ID -notmatch '^[0-9]+$' -or $env:GITHUB_RUN_ATTEMPT -notmatch '^[0-9]+$') {
    throw 'Expected a GitHub-hosted Windows pull_request run.'
}

function Get-FixtureFamily($Identity) {
    Add-Type -TypeDefinition @'
using System;
using System.ComponentModel;
using System.Runtime.InteropServices;
using System.Text;
public static class OwnerConsentFixtureIdentity
{
    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    private struct PackageId
    {
        public uint Reserved, Architecture;
        public ulong Version;
        public string Name, Publisher, ResourceId, PublisherId;
    }

    [DllImport("kernel32.dll", ExactSpelling = true, CharSet = CharSet.Unicode)]
    private static extern int PackageFamilyNameFromId(ref PackageId id, ref uint length, [Out] StringBuilder family);

    public static string Family(string name, string publisher, Version version)
    {
        var id = new PackageId {
            Name = name, Publisher = publisher, Architecture = 9, ResourceId = "", PublisherId = null, Reserved = 0,
            Version = ((ulong)(ushort)version.Major << 48) | ((ulong)(ushort)version.Minor << 32) |
                      ((ulong)(ushort)version.Build << 16) | (ushort)version.Revision
        };
        uint length = 65;
        var family = new StringBuilder((int)length);
        int error = PackageFamilyNameFromId(ref id, ref length, family);
        if (error != 0) throw new Win32Exception(error);
        return family.ToString();
    }
}
'@
    [OwnerConsentFixtureIdentity]::Family($Identity.Name, $Identity.Publisher, [version]$Identity.Version)
}

$repo = (Get-Item -LiteralPath $env:GITHUB_WORKSPACE).FullName
$sourcePath = 'scripts/distribution/windows/msix-payload'
if ((git -C $repo --no-replace-objects rev-parse HEAD) -cne $env:GITHUB_SHA) {
    throw 'The checkout HEAD does not match GITHUB_SHA.'
}
foreach ($name in 'owner-consent-manifest.mjs', 'boot.cpp') {
    $path = "$sourcePath/$name"
    $committed = git -C $repo --no-replace-objects rev-parse "$($env:GITHUB_SHA):$path"
    $onDisk = git -C $repo hash-object --no-filters -- (Join-Path $repo $path)
    if ($committed -cne $onDisk) { throw "Build input differs from the CI commit: $path" }
}
$source = Join-Path $repo $sourcePath

$tempItem = Get-Item -LiteralPath $env:RUNNER_TEMP
if (!$tempItem.PSIsContainer -or ($tempItem.Attributes -band [IO.FileAttributes]::ReparsePoint)) {
    throw 'RUNNER_TEMP must be an ordinary directory.'
}
$runnerTemp = $tempItem.FullName
$root = Join-Path $runnerTemp "msix-owner-consent-$([guid]::NewGuid().ToString('N'))"
$previousTemp = $env:TEMP
$previousTmp = $env:TMP
$retained = $false
New-Item -ItemType Directory -Path $root | Out-Null
try {
    $env:TEMP = $root
    $env:TMP = $root
    Push-Location -LiteralPath $root
    try {
        $nodeItem = Get-Item -LiteralPath $NodePath
        if ($nodeItem.PSIsContainer -or $nodeItem.Name -cne 'node.exe' -or
            ($nodeItem.Attributes -band [IO.FileAttributes]::ReparsePoint)) { throw 'Expected the CI-provisioned Node executable.' }
        $node = $nodeItem.FullName

        $publisher = "CN=Xpotato Owner Consent CI-$(& $node -p "require('node:crypto').randomUUID()")"
        $manifestText = ((& $node (Join-Path $source 'owner-consent-manifest.mjs') $publisher) -join "`n") + "`n"
        $manifest = [xml]$manifestText
        $identity = $manifest.Package.Identity
        $apps = @($manifest.Package.Applications.Application)
        if ($identity.Name -cne 'Xpotato.HubRunner.Runtime' -or $identity.Publisher -cne $publisher -or
            $identity.ProcessorArchitecture -cne 'x64' -or $apps.Count -ne 1 -or
            $apps[0].Id -cne 'OwnerConsent' -or $apps[0].Executable -cne 'HubBoot.exe') {
            throw 'Unexpected owner-consent fixture manifest.'
        }
        $family = Get-FixtureFamily $identity
        if ($family -cnotmatch '^Xpotato\.HubRunner\.Runtime_([0-9a-hjkmnp-tv-z]{13})$') { throw 'Unexpected package family.' }
        $publisherId = $Matches[1]
        $layout = Join-Path $root 'layout'
        New-Item -ItemType Directory -Path $layout | Out-Null
        [IO.File]::WriteAllText((Join-Path $layout 'AppxManifest.xml'), $manifestText)

        Add-Type -AssemblyName System.Drawing.Common
        $logos = @{ 'StoreLogo.png' = 50; 'Square44x44Logo.png' = 44; 'Square150x150Logo.png' = 150 }
        foreach ($logo in $logos.GetEnumerator()) {
            $image = [Drawing.Bitmap]::new($logo.Value, $logo.Value)
            try {
                $image.Save((Join-Path $layout $logo.Key), [Drawing.Imaging.ImageFormat]::Png)
            } finally {
                $image.Dispose()
            }
        }

        $vswhere = Join-Path ${env:ProgramFiles(x86)} 'Microsoft Visual Studio/Installer/vswhere.exe'
        $vs = & $vswhere -latest -products '*' -requires Microsoft.VisualStudio.Component.VC.Tools.x86.x64 -property installationPath
        if (!$vs) { throw 'Visual Studio x64 tools were not found.' }
        & (Join-Path $vs 'Common7/Tools/Launch-VsDevShell.ps1') -Arch amd64 -HostArch amd64 -SkipAutomaticLocation | Out-Host
        $cl = Join-Path $env:VCToolsInstallDir 'bin/Hostx64/x64/cl.exe'
        $makeAppx = Join-Path $env:WindowsSdkVerBinPath 'x64/MakeAppx.exe'
        $exe = Join-Path $layout 'HubBoot.exe'
        $flags = @('/nologo', '/std:c++17', '/W4', '/WX', '/O2', '/MT', '/EHsc', '/utf-8')
        & $cl @flags /DXPOTATO_MSIX_HUB /DXPOTATO_MSIX_OWNER_CONSENT_FIXTURE "/DXPOTATO_MSIX_PUBLISHER_ID=$publisherId" `
            "/Fo$root\HubBoot.obj" "/Fe$exe" (Join-Path $source 'boot.cpp') advapi32.lib bcrypt.lib user32.lib | Out-Host

        $expected = [Collections.Generic.Dictionary[string,string]]::new([StringComparer]::Ordinal)
        foreach ($name in @('AppxManifest.xml', 'HubBoot.exe') + @($logos.Keys)) {
            $expected.Add($name, (Get-FileHash -LiteralPath (Join-Path $layout $name) -Algorithm SHA256).Hash)
        }
        $package = Join-Path $root 'owner-consent.unsigned.msix'
        & $makeAppx pack /d $layout /p $package /h SHA256 /no | Out-Host
        $archive = [IO.Compression.ZipFile]::OpenRead($package)
        try {
            $seen = [Collections.Generic.HashSet[string]]::new([StringComparer]::Ordinal)
            foreach ($entry in $archive.Entries) {
                $name = $entry.FullName
                if (!$seen.Add($name)) { throw "Duplicate package entry: $name" }
                if ($name -cin '[Content_Types].xml', 'AppxBlockMap.xml') { continue }
                if (!$expected.ContainsKey($name)) { throw "Unexpected package entry: $name" }
                $stream = $entry.Open()
                try {
                    $hash = (Get-FileHash -InputStream $stream -Algorithm SHA256).Hash
                    if ($hash -cne $expected[$name]) { throw "Packaged SHA-256 mismatch: $name" }
                } finally {
                    $stream.Dispose()
                }
            }
            if ($seen.Count -ne 7 -or !$seen.Contains('[Content_Types].xml') -or !$seen.Contains('AppxBlockMap.xml')) {
                throw 'Expected five fixture payload files and both MakeAppx metadata files.'
            }
        } finally {
            $archive.Dispose()
        }

        if ($Keep) {
            $result = [pscustomobject]@{ RunRoot = $root; Package = $package
                Sha256 = (Get-FileHash -LiteralPath $package -Algorithm SHA256).Hash; Publisher = $publisher; Family = $family }
            $retained = $true
            $result
        }
    } finally {
        Pop-Location
    }
} finally {
    $env:TEMP = $previousTemp
    $env:TMP = $previousTmp
    if (!$retained) {
        $owned = Get-Item -LiteralPath $root -Force
        if (!$owned.PSIsContainer -or ($owned.Attributes -band [IO.FileAttributes]::ReparsePoint) -or
            $owned.FullName -ne $root -or $owned.Parent.FullName -ne $runnerTemp) {
            throw "Cannot verify the owned fixture directory: $root"
        }
        Remove-Item -LiteralPath $owned.FullName -Recurse -Force
        if (Test-Path -LiteralPath $root) { throw "Fixture directory remains: $root" }
    }
}
