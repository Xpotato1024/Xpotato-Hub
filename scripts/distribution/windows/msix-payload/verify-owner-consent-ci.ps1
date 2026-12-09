[CmdletBinding()]
param([Parameter(Mandatory)][string]$NodePath)

$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest
if ($env:GITHUB_ACTIONS -cne 'true' -or $env:GITHUB_EVENT_NAME -cne 'pull_request' -or
    $env:RUNNER_ENVIRONMENT -cne 'github-hosted' -or $env:RUNNER_OS -cne 'Windows' -or
    $env:GITHUB_SHA -cnotmatch '\A[a-f0-9]{40}\z' -or
    $env:GITHUB_RUN_ID -cnotmatch '\A[0-9]+\z' -or $env:GITHUB_RUN_ATTEMPT -cnotmatch '\A[0-9]+\z') {
    throw 'OWNER_CONSENT_CI_PREFLIGHT=FAIL expected a GitHub-hosted Windows pull_request runner.'
}
$identity = [Security.Principal.WindowsIdentity]::GetCurrent()
try {
    $principal = [Security.Principal.WindowsPrincipal]::new($identity)
    if (!$principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator) -or
        $identity.Name -ine "$([Environment]::MachineName)\runneradmin" -or ![Environment]::UserInteractive) {
        throw 'OWNER_CONSENT_CI_PREFLIGHT=FAIL expected the elevated interactive local runneradmin account.'
    }
    $sid = $identity.User.Value
} finally {
    $identity.Dispose()
}
$IdentityName = 'Xpotato.HubRunner.Runtime'
$runnerTemp = Get-Item -LiteralPath $env:RUNNER_TEMP -Force
if (!$runnerTemp.PSIsContainer -or ($runnerTemp.Attributes -band [IO.FileAttributes]::ReparsePoint)) {
    throw 'OWNER_CONSENT_CI_PREFLIGHT=FAIL invalid runner temporary directory.'
}
$localAppData = [Environment]::GetFolderPath('LocalApplicationData', 'DoNotVerify')
if (!$localAppData -or (Test-Path -LiteralPath (Join-Path $localAppData 'Xpotato\hub\provider-owner-binding.json'))) {
    throw 'OWNER_CONSENT_CI_PREFLIGHT=FAIL expected a hosted profile without a provider owner binding.'
}

function Assert-PlainFile([string]$Path) {
    $item = Get-Item -LiteralPath $Path -Force
    if ($item -isnot [IO.FileInfo] -or ($item.Attributes -band [IO.FileAttributes]::ReparsePoint)) {
        throw "Expected an ordinary file at $Path."
    }
    $item.FullName
}

function Get-PackageEvidence([string]$Path, [string]$SignerThumbprint) {
    $archive = [IO.Compression.ZipFile]::OpenRead($Path)
    try {
        $entries = @($archive.Entries | Where-Object { $_.FullName -ieq 'AppxManifest.xml' })
        if ($entries.Count -ne 1 -or $entries[0].FullName -cne 'AppxManifest.xml' -or $entries[0].Length -gt 65536) {
            throw 'Expected a single bounded AppxManifest.xml.'
        }
        $stream = $entries[0].Open()
        $reader = [Xml.XmlReader]::Create($stream)
        try {
            $document = [Xml.XmlDocument]::new()
            $document.XmlResolver = $null
            $document.Load($reader)
        } finally {
            $reader.Dispose()
            $stream.Dispose()
        }
        $id = $document.SelectSingleNode("/*[local-name()='Package']/*[local-name()='Identity']")
        if (!$id -or $id.Name -cne $IdentityName -or $id.Publisher -cne $publisher -or
            $id.ProcessorArchitecture -cne 'x64' -or $id.HasAttribute('ResourceId') -or $id.Version -cnotmatch '\A[0-9]+(?:\.[0-9]+){3}\z') {
            throw 'Unexpected synthetic manifest identity.'
        }
        $apps = $document.SelectNodes("/*[local-name()='Package']/*[local-name()='Applications']/*[local-name()='Application']")
        if ($apps.Count -ne 1 -or $apps[0].GetAttribute('Id') -cne 'OwnerConsent' -or
            $apps[0].GetAttribute('Executable') -cne 'HubBoot.exe') {
            throw 'Expected exactly one OwnerConsent fixture application.'
        }
        $signature = @($archive.Entries | Where-Object { $_.FullName -ieq 'AppxSignature.p7x' })
        if ($SignerThumbprint) {
            if ($signature.Count -ne 1 -or $signature[0].Length -lt 5 -or $signature[0].Length -gt 131072) { throw 'Invalid MSIX signature entry.' }
            $stream = $signature[0].Open()
            $bytes = [IO.MemoryStream]::new()
            try {
                $stream.CopyTo($bytes)
            } finally {
                $stream.Dispose()
                $signatureBytes = $bytes.ToArray()
                $bytes.Dispose()
            }
            if ([Text.Encoding]::ASCII.GetString($signatureBytes, 0, 4) -cne 'PKCX') {
                throw 'Invalid MSIX signature header.'
            }
            $cms = [Security.Cryptography.Pkcs.SignedCms]::new()
            $cms.Decode([byte[]]$signatureBytes[4..($signatureBytes.Length - 1)])
            if ($cms.SignerInfos.Count -ne 1 -or !$cms.SignerInfos[0].Certificate -or
                $cms.SignerInfos[0].Certificate.Thumbprint -cne $SignerThumbprint) {
                throw 'MSIX signer thumbprint differs from the CI certificate.'
            }
        } elseif ($signature.Count) {
            throw 'Expected an unsigned fixture MSIX.'
        }
        $id.Version
    } finally {
        $archive.Dispose()
    }
}

function Get-FixtureRegistration {
    Get-AppxPackage -User $sid -Name $IdentityName | Where-Object { $_.PackageFamilyName -ceq $family }
}

function Invoke-Cleanup([string]$Step, [scriptblock]$Action) {
    try {
        & $Action
    } catch {
        $failures.Add($Step)
        Write-Warning "OWNER_CONSENT_CI_${Step}=FAIL $($_.Exception.Message)"
    }
}

function Invoke-Consent([string]$Action, [int]$ExpectedExit) {
    $stdout = Join-Path $root "$Action.stdout.txt"
    $stderr = Join-Path $root "$Action.stderr.txt"
    $argv = '--hosted-owner-consent-ci "{0}" "{1}" "{2}" {3}' -f $fullName, $hub, $sid, $Action
    $process = Start-Process -FilePath $helper -ArgumentList $argv -WindowStyle Hidden -WorkingDirectory $root -RedirectStandardOutput $stdout -RedirectStandardError $stderr -PassThru
    try {
        $clock = [Diagnostics.Stopwatch]::StartNew()
        while (!$process.WaitForExit(100)) {
            if ($clock.ElapsedMilliseconds -ge 25000 -or (Get-Item -LiteralPath $stdout).Length -gt 65536 -or (Get-Item -LiteralPath $stderr).Length -gt 65536) {
                throw "$Action helper exceeded the time or output limit."
            }
        }
        if ((Get-Item -LiteralPath $stdout).Length -gt 65536 -or (Get-Item -LiteralPath $stderr).Length -gt 65536) {
            throw "$Action helper exceeded the output limit."
        }
        $output = [IO.File]::ReadAllLines($stdout)
        $pids = @($output | ForEach-Object { $pidRegex.Match($_) } | Where-Object Success)
        $exits = @($output | ForEach-Object { $exitRegex.Match($_) } | Where-Object Success)
        if ($process.ExitCode -ne $ExpectedExit -or $pids.Count -ne 1 -or $exits.Count -ne 1 -or
            $pids[0].Groups['pid'].Value -cnotmatch '\A[1-9][0-9]{0,9}\z' -or
            $exits[0].Groups['pid'].Value -cne $pids[0].Groups['pid'].Value -or
            $exits[0].Groups['exit'].Value -cne [string]$ExpectedExit) {
            throw "$Action helper exit $($process.ExitCode) or activation evidence was invalid. stdout: $($output -join ' ') stderr: $([IO.File]::ReadAllText($stderr))"
        }
        Write-Host "OWNER_CONSENT_CI_ACTION=PASS action=$Action package_pid=$($pids[0].Groups['pid'].Value) exit=$ExpectedExit"
    } finally {
        try {
            if (!$process.HasExited) {
                $process.Kill()
                if (!$process.WaitForExit(5000)) { throw "Could not stop the $Action CI helper." }
            }
        } finally {
            $process.Dispose()
        }
    }
}

Add-Type -AssemblyName System.IO.Compression.FileSystem
$NodePath = Assert-PlainFile $NodePath
$pidRegex = [regex]::new('\AMSIX_OWNER_CONSENT_VERIFIED_PID=(?<pid>[1-9][0-9]*)\z')
$exitRegex = [regex]::new('\AMSIX_OWNER_CONSENT_EXIT pid=(?<pid>[1-9][0-9]*) exit=(?<exit>[0-9]+)\z')
$failures = [Collections.Generic.List[string]]::new()
$root = $cert = $signingPath = $trustPath = $keyName = $null
$installStarted = $false
$stage = 'PACK'
try {
    $fixture = & (Join-Path $PSScriptRoot 'pack-owner-consent-ci.ps1') -NodePath $NodePath -Keep
    $candidate = Get-Item -LiteralPath $fixture.RunRoot -Force
    if (!$candidate.PSIsContainer -or $candidate.FullName -cne $fixture.RunRoot -or
        $candidate.Parent.FullName -cne $runnerTemp.FullName -or ($candidate.Attributes -band [IO.FileAttributes]::ReparsePoint) -or
        $candidate.Name -cnotmatch '\A[a-z][a-z0-9-]*-[a-f0-9]{32}\z') { throw 'Expected an owned pack directory directly under RUNNER_TEMP.' }
    $root = $candidate.FullName
    if ($fixture.Publisher -cnotmatch '^CN=Xpotato Owner Consent CI-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$') {
        throw 'Unexpected synthetic publisher.'
    }
    $publisher = $fixture.Publisher
    $SignTool = Assert-PlainFile (Join-Path $env:WindowsSdkVerBinPath 'x64/SignTool.exe')
    $cl = Assert-PlainFile (Join-Path $env:VCToolsInstallDir 'bin/Hostx64/x64/cl.exe')
    $unsigned = Assert-PlainFile $fixture.Package
    $directory = (Get-Item -LiteralPath $unsigned).Directory
    while ($directory -and $directory.FullName -cne $root) {
        if ($directory.Attributes -band [IO.FileAttributes]::ReparsePoint) {
            throw 'A package parent is a reparse point.'
        }
        $directory = $directory.Parent
    }
    if (!$directory -or $unsigned -cne $fixture.Package -or [IO.Path]::GetExtension($unsigned) -cne '.msix' -or
        $fixture.Publisher -cne $publisher -or $fixture.Sha256 -cnotmatch '\A[0-9A-Fa-f]{64}\z' -or
        (Get-FileHash -LiteralPath $unsigned -Algorithm SHA256).Hash -ine $fixture.Sha256) { throw 'The unsigned fixture path, publisher or hash differed from the pack result.' }
    $family = $fixture.Family
    if ($family -cnotmatch '^Xpotato\.HubRunner\.Runtime_([0-9a-hjkmnp-tv-z]{13})$') {
        throw 'Unexpected synthetic package family.'
    }
    $publisherId = $Matches[1]
    $version = Get-PackageEvidence $unsigned ''
    $fullName = "${IdentityName}_${version}_x64__$publisherId"
    if (Get-FixtureRegistration) { throw "The synthetic family is already registered for $sid." }

    $stage = 'SIGN'
    $signed = Join-Path $root 'owner-consent-ci.signed.msix'
    [IO.File]::Copy($unsigned, $signed, $false)
    if ((Get-FileHash -LiteralPath $signed -Algorithm SHA256).Hash -ine $fixture.Sha256) { throw 'The signing copy differs from the unsigned fixture.' }
    $certOptions = @{
        Type = 'Custom'; Subject = $publisher; CertStoreLocation = 'Cert:\CurrentUser\My'
        Provider = 'Microsoft Software Key Storage Provider'; KeyAlgorithm = 'RSA'; KeyUsage = 'DigitalSignature'
        KeyExportPolicy = 'NonExportable'; HashAlgorithm = 'SHA256'; NotAfter = (Get-Date).AddHours(1)
        TextExtension = @('2.5.29.37={text}1.3.6.1.5.5.7.3.3', '2.5.29.19={text}')
    }
    $cert = New-SelfSignedCertificate @certOptions
    $thumbprint = $cert.Thumbprint
    $signingPath = "Cert:\CurrentUser\My\$thumbprint"
    $key = [Security.Cryptography.X509Certificates.RSACertificateExtensions]::GetRSAPrivateKey($cert)
    try {
        $keyName = $key.Key.KeyName
        if (!$keyName -or $key.Key.IsMachineKey -or $key.Key.ExportPolicy -ne 0 -or $cert.Subject -cne $publisher) { throw 'Unexpected CI signing key or certificate.' }
    } finally {
        if ($key) { $key.Dispose() }
    }
    & $SignTool sign /fd SHA256 /s My /sha1 $thumbprint $signed
    if ($LASTEXITCODE -ne 0) { throw "SignTool sign exited $LASTEXITCODE." }
    $signedSha = (Get-FileHash -LiteralPath $signed -Algorithm SHA256).Hash
    if ($signedSha -ieq $fixture.Sha256 -or
        (Get-FileHash -LiteralPath $unsigned -Algorithm SHA256).Hash -ine $fixture.Sha256) {
        throw 'Signing failed to preserve the unsigned fixture and produce a distinct signed copy.'
    }

    $stage = 'VERIFY'
    $candidateTrustPath = "Cert:\LocalMachine\TrustedPeople\$thumbprint"
    if (Test-Path -LiteralPath $candidateTrustPath) { throw 'The fixture certificate is already trusted.' }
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
    $trusted = Get-Item -LiteralPath $trustPath
    try {
        if ($trusted.HasPrivateKey -or $trusted.Subject -cne $publisher -or $trusted.Thumbprint -cne $thumbprint) {
            throw 'Unexpected certificate in LocalMachine TrustedPeople.'
        }
    } finally { $trusted.Dispose() }
    & $SignTool verify /pa /v $signed
    if ($LASTEXITCODE -ne 0) { throw "SignTool verify exited $LASTEXITCODE." }
    if ((Get-PackageEvidence $signed $thumbprint) -cne $version -or
        (Get-FileHash -LiteralPath $signed -Algorithm SHA256).Hash -cne $signedSha) {
        throw 'The signed fixture identity or hash changed during verification.'
    }

    $stage = 'INSTALL'
    $installStarted = $true
    Add-AppxPackage -Path $signed
    $package = @(Get-FixtureRegistration)
    if ($package.Count -ne 1 -or $package[0].PackageFullName -cne $fullName -or
        $package[0].Publisher -cne $publisher -or $package[0].Status -ne 'Ok' -or !$package[0].InstallLocation) {
        throw "Unexpected current-user Appx registration for $fullName."
    }
    $hub = Assert-PlainFile (Join-Path $package[0].InstallLocation 'HubBoot.exe')

    $stage = 'COMPILE'
    $source = Assert-PlainFile (Join-Path $PSScriptRoot 'owner-consent-ui-ci.cpp')
    $helper = Join-Path $root 'owner-consent-ui-ci.exe'
    Push-Location -LiteralPath $root
    $previousTemp = $env:TEMP
    $previousTmp = $env:TMP
    try {
        $env:TEMP = $env:TMP = $root
        & $cl /nologo /W4 /WX /EHsc /std:c++17 /MT /DUNICODE /D_UNICODE "/Fe:$helper" $source /link advapi32.lib ole32.lib oleaut32.lib psapi.lib runtimeobject.lib shell32.lib user32.lib uuid.lib
        if ($LASTEXITCODE -ne 0) { throw "MSVC exited $LASTEXITCODE." }
        $helper = Assert-PlainFile $helper
    } finally {
        $env:TEMP = $previousTemp
        $env:TMP = $previousTmp
        Pop-Location
    }
    $stage = 'CANCEL'
    Invoke-Consent cancel 19
    $stage = 'OK'
    Invoke-Consent ok 0
} catch {
    $failures.Add($stage)
    Write-Warning "OWNER_CONSENT_CI_${stage}=FAIL $($_.Exception.Message)"
} finally {
    if ($installStarted) {
        Invoke-Cleanup 'PACKAGE_CLEANUP' {
            $registration = @(Get-FixtureRegistration)
            if ($registration.Count) {
                if ($registration.Count -ne 1 -or $registration[0].PackageFullName -cne $fullName -or
                    $registration[0].Publisher -cne $publisher) { throw 'Unexpected registration in the synthetic family.' }
                Remove-AppxPackage -Package $fullName
            }
            if (Get-FixtureRegistration) { throw "Fixture registration remains for $sid." }
        }
    }
    if ($trustPath) {
        Invoke-Cleanup 'TRUST_CLEANUP' {
            if (Test-Path -LiteralPath $trustPath) { Remove-Item -LiteralPath $trustPath }
            if (Test-Path -LiteralPath $trustPath) { throw "Fixture trust remains at $trustPath." }
        }
    }
    if ($cert) { $cert.Dispose() }
    if ($signingPath) {
        Invoke-Cleanup 'CERT_KEY_CLEANUP' {
            if (Test-Path -LiteralPath $signingPath) { Remove-Item -LiteralPath $signingPath -DeleteKey }
            if ((Test-Path -LiteralPath $signingPath) -or !$keyName -or
                [Security.Cryptography.CngKey]::Exists($keyName, [Security.Cryptography.CngProvider]::MicrosoftSoftwareKeyStorageProvider)) {
                throw "Could not verify removal of the fixture certificate and key at $signingPath."
            }
        }
    }
    if ($root) {
        Invoke-Cleanup 'TEMP_CLEANUP' {
            $owned = Get-Item -LiteralPath $root -Force
            if (!$owned.PSIsContainer -or $owned.FullName -cne $root -or
                $owned.Parent.FullName -cne $runnerTemp.FullName -or ($owned.Attributes -band [IO.FileAttributes]::ReparsePoint)) {
                throw "Could not revalidate the owned fixture directory at $root."
            }
            $pending = [Collections.Generic.Stack[string]]::new()
            $pending.Push($root)
            while ($pending.Count) {
                foreach ($entry in (Get-ChildItem -LiteralPath $pending.Pop() -Force)) {
                    if ($entry.Attributes -band [IO.FileAttributes]::ReparsePoint) { throw "Unexpected reparse point at $($entry.FullName)." }
                    if ($entry.PSIsContainer) { $pending.Push($entry.FullName) }
                }
            }
            Remove-Item -LiteralPath $root -Recurse -Force
            if (Test-Path -LiteralPath $root) { throw "Fixture directory remains at $root." }
        }
    }
}
if ($failures.Count) { throw "Owner consent CI verification failed in $($failures -join ', ')." }
Write-Host "OWNER_CONSENT_CI=PASS revision=$env:GITHUB_SHA package=$fullName sha256=$signedSha thumbprint=$thumbprint"
