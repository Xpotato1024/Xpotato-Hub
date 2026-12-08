$ErrorActionPreference = 'Stop'
$PSNativeCommandUseErrorActionPreference = $true
Set-StrictMode -Version Latest

if (!$IsWindows -or $env:RUNNER_ENVIRONMENT -cne 'github-hosted' -or
    $env:GITHUB_EVENT_NAME -cne 'pull_request' -or $env:GITHUB_SHA -cnotmatch '^[a-f0-9]{40}$' -or
    $env:GITHUB_RUN_ID -notmatch '^[0-9]+$' -or $env:GITHUB_RUN_ATTEMPT -notmatch '^[0-9]+$') {
    throw 'Expected a GitHub-hosted Windows pull_request run.'
}

# Same official Windows x64 archive as the installer check. Pin the archive and node.exe.
$nodeVersion = '26.14.0'
$archiveSha = '3a86e25cddbf8d669289f91130c59ba6b0d4a0f4726a5a1d85f26ea50806920c'
$nodeSha = '14c768f33959dd5678c37be4d8c31784f6821dedd3b7fe49831858d6d1345623'
$sourcePath = 'scripts/distribution/windows/msix-payload'
$repo = (Get-Item -LiteralPath $env:GITHUB_WORKSPACE).FullName
$revision = $env:GITHUB_SHA
if ((git -C $repo --no-replace-objects rev-parse HEAD) -cne $revision) {
    throw 'The checkout HEAD does not match GITHUB_SHA.'
}
foreach ($name in 'build.mjs', 'boot.cpp', 'AppxManifest.xml', 'activate-ci.cpp', 'file-object-ci.cpp', 'install-ci.ps1') {
    $path = "$sourcePath/$name"
    $committed = git -C $repo --no-replace-objects rev-parse "${revision}:$path"
    $onDisk = git -C $repo hash-object --no-filters -- $path
    if ($committed -cne $onDisk) { throw "Build input differs from the CI commit: $path" }
}

function Assert-Hash($Path, $Expected) {
    if ((Get-FileHash -LiteralPath $Path -Algorithm SHA256).Hash -ine $Expected) {
        throw "SHA-256 mismatch: $(Split-Path -Leaf $Path)"
    }
}

function Get-ArchiveLicenseHash($Archive, $NodeDist) {
    # Bundled packages can have their own LICENSE files below the distribution root.
    $entries = @($Archive.Entries | Where-Object { $_.FullName -match '^(?:[^/\\]+[/\\])?LICENSE[. ]*[/\\]*$' })
    if ($entries.Count -ne 1 -or $entries[0].FullName -cne "$NodeDist/LICENSE") {
        throw "Expected exactly one distribution LICENSE archive entry at $NodeDist/LICENSE."
    }
    $stream = $entries[0].Open()
    try {
        return (Get-FileHash -InputStream $stream -Algorithm SHA256).Hash.ToLowerInvariant()
    } finally {
        $stream.Dispose()
    }
}

function Get-FixtureFamily($Identity) {
    Add-Type -TypeDefinition @'
using System;
using System.ComponentModel;
using System.Runtime.InteropServices;
using System.Text;

public static class MsixFixtureIdentity
{
    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    private struct PackageId
    {
        public uint Reserved, Architecture;
        public ulong Version;
        public string Name, Publisher, ResourceId, PublisherId;
    }

    [DllImport("kernel32.dll", ExactSpelling = true, CharSet = CharSet.Unicode)]
    private static extern int PackageFamilyNameFromId(
        ref PackageId id, ref uint length, [Out] StringBuilder family);

    public static string Family(string name, string publisher, Version version)
    {
        var id = new PackageId {
            Name = name, Publisher = publisher, Architecture = 9,
            ResourceId = "", PublisherId = null, Reserved = 0,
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
    [MsixFixtureIdentity]::Family($Identity.Name, $Identity.Publisher, [version]$Identity.Version)
}

$runnerTemp = (Get-Item -LiteralPath $env:RUNNER_TEMP).FullName
$root = Join-Path $runnerTemp "msix-runtime-$([guid]::NewGuid().ToString('N'))"
New-Item -ItemType Directory -Path $root | Out-Null
$previousTemp = $env:TEMP
$previousTmp = $env:TMP
Push-Location -LiteralPath $root
try {
    $identity = [Security.Principal.WindowsIdentity]::GetCurrent()
    try {
        $acl = Get-Acl -LiteralPath $root
        $acl.SetAccessRuleProtection($true, $false)
        foreach ($sid in @($identity.User, [Security.Principal.SecurityIdentifier]::new('S-1-5-18'))) {
            $acl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new(
                $sid, 'FullControl', 'ContainerInherit, ObjectInherit', 'None', 'Allow'))
        }
        Set-Acl -LiteralPath $root -AclObject $acl
    } finally {
        $identity.Dispose()
    }
    $env:TEMP = $env:TMP = $root
    $env:NODE_DISABLE_COMPILE_CACHE = '1'
    $env:NODE_OPTIONS = $null
    $env:NODE_PATH = $null
    $nodeDist = "node-v$nodeVersion-win-x64"
    $download = Join-Path $root "$nodeDist.zip"
    Invoke-WebRequest -Uri "https://nodejs.org/dist/v$nodeVersion/$nodeDist.zip" -OutFile $download -TimeoutSec 90
    Assert-Hash $download $archiveSha
    $nodeArchive = [IO.Compression.ZipFile]::OpenRead($download)
    try {
        $licenseSha = Get-ArchiveLicenseHash $nodeArchive $nodeDist
    } finally {
        $nodeArchive.Dispose()
    }
    Expand-Archive -LiteralPath $download -DestinationPath $root
    $node = Join-Path $root "$nodeDist/node.exe"
    $license = Join-Path $root "$nodeDist/LICENSE"
    Assert-Hash $node $nodeSha
    Assert-Hash $license $licenseSha
    if ((& $node -p 'process.version + " " + process.platform + " " + process.arch') -cne "v$nodeVersion win32 x64") {
        throw 'Expected the pinned Windows x64 build host.'
    }

    $source = Join-Path $repo $sourcePath
    & $node --test (Join-Path $source 'build.test.mjs') (Join-Path $source 'boot.test.mjs')
    $build = Join-Path $source 'build.mjs'
    $inspect = & $node --experimental-vm-modules $build --revision $revision --inspect |
        Out-String | ConvertFrom-Json -AsHashtable
    $layout = Join-Path $root 'layout'
    & $node --experimental-vm-modules $build --revision $revision --unsigned-fixture-dir $layout `
        --node $node --node-sha256 $nodeSha --node-license $license --node-license-sha256 $licenseSha

    $payloadManifest = Join-Path $layout 'payload-manifest.json'
    $staged = Get-Content -Raw -LiteralPath $payloadManifest | ConvertFrom-Json -AsHashtable
    $expected = [Collections.Generic.Dictionary[string,string]]::new([StringComparer]::Ordinal)
    foreach ($file in $inspect.files.GetEnumerator()) {
        if ($file.Key -cnotmatch '\.(mjs|ts|html|css|md)$|(^|/)(LICENSE|NOTICE|SOURCE\.json)$') {
            throw "Unexpected runtime asset type: $($file.Key)"
        }
        $expected.Add($file.Key, $file.Value)
    }
    $expected.Add('bin/node.exe', $nodeSha)
    $expected.Add('licenses/Node-LICENSE.txt', $licenseSha)
    if ($staged.schemaVersion -ne 1 -or $staged.revision -cne $revision -or
        $staged.executable -cne 'bin/node.exe' -or $staged.entrypoints.hub -cne 'hub-entry.mjs' -or
        $staged.entrypoints.runner -cne 'apps/local-runner/cli.mjs' -or $staged.files.Count -ne $expected.Count) {
        throw 'Unexpected runtime payload manifest.'
    }
    foreach ($name in $expected.Keys) {
        if ($staged.files[$name] -cne $expected[$name]) { throw "Wrong manifest hash: $name" }
    }
    foreach ($name in $inspect.files.Keys) {
        $content = Get-Content -Raw -LiteralPath (Join-Path $layout $name)
        if ($content -cmatch 'node:sea|runner-sea-run-|-----BEGIN (?:[A-Z]+ )*PRIVATE KEY-----') {
            throw "Found SEA extraction code or private key material in runtime asset: $name"
        }
    }
    foreach ($name in 'hub-entry.mjs', 'apps/local-hub/server.mjs', 'apps/local-runner/cli.mjs',
                       'public/management.html', 'public/management.mjs', 'public/style.css',
                       'project-overview/index.html', 'project-overview/app.mjs', 'project-overview/styles.css') {
        if (!$expected.ContainsKey($name)) { throw "Missing real runtime asset: $name" }
    }

    # Use the existing CI-only synthetic subject pattern and derive identity without a certificate.
    $publisher = "CN=Xpotato MSIX CI Fixture $env:GITHUB_RUN_ID-$env:GITHUB_RUN_ATTEMPT"
    $manifest = Join-Path $layout 'AppxManifest.xml'
    $template = Get-Content -Raw -LiteralPath (Join-Path $source 'AppxManifest.xml')
    $manifestText = $template.Replace('@PUBLISHER@', [Security.SecurityElement]::Escape($publisher))
    $manifestXml = [xml]$manifestText
    $identity = $manifestXml.Package.Identity
    if ($identity.Publisher -cne $publisher -or $identity.ProcessorArchitecture -cne 'x64') {
        throw 'Unexpected synthetic manifest identity.'
    }
    $apps = @($manifestXml.Package.Applications.Application | ForEach-Object { "$($_.Id):$($_.Executable)" })
    if ($apps.Count -ne 2 -or 'Hub:HubBoot.exe' -cnotin $apps -or 'Runner:RunnerBoot.exe' -cnotin $apps) {
        throw 'Expected exactly the real Hub and Runner boot entrypoints.'
    }
    [IO.File]::WriteAllText($manifest, $manifestText)
    $family = Get-FixtureFamily $identity
    if ($family -cnotmatch '^Xpotato\.HubRunner\.Runtime_([0-9a-hjkmnp-tv-z]{13})$') {
        throw 'Unexpected runtime package family.'
    }
    $publisherId = $Matches[1]

    Add-Type -AssemblyName System.Drawing.Common
    $logos = @{ 'StoreLogo.png' = 50; 'Square44x44Logo.png' = 44; 'Square150x150Logo.png' = 150 }
    foreach ($file in $logos.GetEnumerator()) {
        $image = [Drawing.Bitmap]::new($file.Value, $file.Value)
        try {
            $image.Save((Join-Path $layout $file.Key), [Drawing.Imaging.ImageFormat]::Png)
        } finally {
            $image.Dispose()
        }
    }

    $vswhere = Join-Path ${env:ProgramFiles(x86)} 'Microsoft Visual Studio/Installer/vswhere.exe'
    $vs = & $vswhere -latest -products '*' -requires Microsoft.VisualStudio.Component.VC.Tools.x86.x64 -property installationPath
    if (!$vs) { throw 'Visual Studio x64 tools were not found.' }
    & (Join-Path $vs 'Common7/Tools/Launch-VsDevShell.ps1') -Arch amd64 -HostArch amd64 -SkipAutomaticLocation
    $cl = Join-Path $env:VCToolsInstallDir 'bin/Hostx64/x64/cl.exe'
    $makeAppx = Join-Path $env:WindowsSdkVerBinPath 'x64/MakeAppx.exe'
    $cpp = Join-Path $source 'boot.cpp'
    $fileObject = Join-Path $source 'file-object-ci.cpp'
    $runtimeCompilerFlags = @('/nologo', '/std:c++17', '/W4', '/WX', '/O2', '/MT', '/EHsc')
    # Pin the owned fixture root in the CI binary. Activation arguments cannot select it.
    $header = Join-Path $root 'authority-fixture-root.h'
    $literal = $root.Replace('\', '\\')
    [IO.File]::WriteAllText($header, ('constexpr wchar_t authorityFixtureRoot[] = L"' + $literal + '";'))
    $packagedFileObject = Join-Path $root 'FileObjectPackaged.obj'
    & $cl @runtimeCompilerFlags /utf-8 /c /DXPOTATO_MSIX_FILE_OBJECT_CI "/I$root" "/Fo$packagedFileObject" $fileObject
    foreach ($app in 'Hub', 'Runner') {
        $name = "${app}Boot"
        $exe = Join-Path $layout "$name.exe"
        $flags = $runtimeCompilerFlags + @("/DXPOTATO_MSIX_PUBLISHER_ID=$publisherId", "/Fo$root\$name.obj", "/Fe$exe")
        if ($app -ceq 'Hub') {
            & $cl @flags /DXPOTATO_MSIX_HUB /DXPOTATO_MSIX_FILE_OBJECT_CI $cpp $packagedFileObject advapi32.lib bcrypt.lib
        } else {
            & $cl @flags $cpp
        }
        $binary = [IO.File]::ReadAllBytes($exe)
        $binaryText = [Text.Encoding]::Latin1.GetString($binary)
        $wideFamily = [Text.Encoding]::Latin1.GetString([Text.Encoding]::Unicode.GetBytes($family))
        if (!$binaryText.Contains($wideFamily)) { throw "Missing compiled package family in $name.exe." }
    }
    $hubSha = (Get-FileHash -LiteralPath (Join-Path $layout 'HubBoot.exe')).Hash
    $runnerSha = (Get-FileHash -LiteralPath (Join-Path $layout 'RunnerBoot.exe')).Hash
    if ($hubSha -eq $runnerSha) { throw 'Expected distinct Hub and Runner boot executables.' }

    foreach ($name in @('payload-manifest.json', 'AppxManifest.xml', 'HubBoot.exe', 'RunnerBoot.exe') + @($logos.Keys)) {
        $expected.Add($name, (Get-FileHash -LiteralPath (Join-Path $layout $name)).Hash)
    }
    $package = Join-Path $root 'hub-runner-runtime.unsigned.msix'
    & $makeAppx pack /d $layout /p $package /h SHA256 /no

    $archive = [IO.Compression.ZipFile]::OpenRead($package)
    try {
        $metadata = [Collections.Generic.HashSet[string]]::new([StringComparer]::Ordinal)
        [void]$metadata.Add('AppxBlockMap.xml')
        [void]$metadata.Add('[Content_Types].xml')
        foreach ($entry in $archive.Entries) {
            $name = $entry.FullName.Replace('\', '/')
            if ($metadata.Remove($name)) { continue }
            if (!$expected.ContainsKey($name)) { throw "Unexpected or duplicate MSIX entry: $name" }
            $stream = $entry.Open()
            try {
                if ((Get-FileHash -InputStream $stream -Algorithm SHA256).Hash -ine $expected[$name]) {
                    throw "Packaged bytes differ from verified input: $name"
                }
            } finally {
                $stream.Dispose()
            }
            [void]$expected.Remove($name)
        }
        if ($expected.Count -or $metadata.Count) { throw 'Missing verified runtime files or MSIX metadata.' }
    } finally {
        $archive.Dispose()
    }
    $unsignedSha = (Get-FileHash -LiteralPath $package -Algorithm SHA256).Hash
    Write-Host "MSIX_RUNTIME_UNSIGNED=PASS revision=$revision family=$family sha256=$unsignedSha"

    $activator = Join-Path $root 'ActivateRuntime.exe'
    & $cl /nologo /W4 /WX /O2 /MT /EHsc "/Fo$root\ActivateRuntime.obj" "/Fe$activator" `
        (Join-Path $source 'activate-ci.cpp') ole32.lib uuid.lib advapi32.lib
    $fileObjectExe = Join-Path $root 'FileObject.exe'
    & $cl @runtimeCompilerFlags "/Fo$root\FileObject.obj" "/Fe$fileObjectExe" $fileObject advapi32.lib bcrypt.lib

    # Exercise the same native reader before installing the package or changing trust.
    & {
        $PSNativeCommandUseErrorActionPreference = $false
        $fixture = Join-Path $root 'fixture tasks.json'
        function Assert-FixtureReadRejected($path) {
            $proof = & $fileObjectExe $path
            if ($LASTEXITCODE -ne 1 -or $null -ne $proof) { throw 'Expected the native fixture read to fail closed.' }
        }
        Assert-FixtureReadRejected $fixture
        $identity = [Security.Principal.WindowsIdentity]::GetCurrent()
        try { $sid = $identity.User.Value } finally { $identity.Dispose() }
        $proofs = foreach ($fixtureRevision in 1, 2) {
            [IO.File]::WriteAllText($fixture, ('{"revision":' + $fixtureRevision + '}'))
            $digest = (Get-FileHash -LiteralPath $fixture).Hash.ToLowerInvariant()
            $proof = & $fileObjectExe $fixture
            if ($LASTEXITCODE -ne 0 -or $proof -isnot [string] -or
                !$proof.StartsWith("${sid}:${digest}:", [StringComparison]::Ordinal)) {
                throw 'Native fixture proof differs from the caller SID or payload digest.'
            }
            $proof
        }
        if ($proofs[0] -ceq $proofs[1]) { throw 'The old fixture proof survived a payload change.' }
        Assert-FixtureReadRejected "$root\.\fixture tasks.json"
        Assert-FixtureReadRejected "$($fixture):stream"
        foreach ($length in 0, 4097) {
            [IO.File]::WriteAllBytes($fixture, [byte[]]::new($length))
            Assert-FixtureReadRejected $fixture
        }
        Remove-Item -LiteralPath $fixture
    }
    Write-Host 'MSIX_RUNTIME_NATIVE_FIXTURE_READ=PASS'
    $signTool = Join-Path $env:WindowsSdkVerBinPath 'x64/SignTool.exe'
    # Use the native Appx and PKI modules in Windows PowerShell.
    & (Join-Path $env:SystemRoot 'System32/WindowsPowerShell/v1.0/powershell.exe') -NoLogo -NoProfile -NonInteractive `
        -File (Join-Path $source 'install-ci.ps1') -Publisher $publisher -Family $family `
        -UnsignedSha $unsignedSha -HubSha $hubSha -RunnerSha $runnerSha -NodeSha $nodeSha -SignTool $signTool
} finally {
    Pop-Location
    $env:TEMP = $previousTemp
    $env:TMP = $previousTmp
    $owned = Get-Item -LiteralPath $root
    if (!$owned.PSIsContainer -or $owned.FullName -cne $root -or $owned.Parent.FullName -cne $runnerTemp -or
        ($owned.Attributes -band [IO.FileAttributes]::ReparsePoint)) {
        throw "Unexpected MSIX runtime temporary root: $root"
    }
    Remove-Item -LiteralPath $owned.FullName -Recurse -Force
    if (Test-Path -LiteralPath $root) { throw "MSIX runtime temporary root still exists: $root" }
    Write-Host 'MSIX_RUNTIME_TEMP_CLEANUP=PASS'
}
