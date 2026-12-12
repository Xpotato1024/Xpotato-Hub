#requires -Version 7.0

$ErrorActionPreference = 'Stop'

try {
    $options = @{}
    for ($index = 0; $index -lt $args.Count; $index++) {
        $name = $args[$index]
        if ($name -notin @('-SetupPath', '-LicensePath', '-LogPath', '-NonInteractive', '-AcceptLicense') -or
            $options.ContainsKey($name)) {
            throw 'Use each option at most once: -SetupPath, -LicensePath, -LogPath, -NonInteractive, -AcceptLicense.'
        }
        if ($name -eq '-NonInteractive') {
            $options[$name] = $true
            continue
        }

        $index++
        if ($index -ge $args.Count -or [string]::IsNullOrWhiteSpace($args[$index])) {
            throw "Supply a value for $name."
        }
        $options[$name] = $args[$index]
    }

    $nonInteractive = $options.ContainsKey('-NonInteractive')
    if ($options.ContainsKey('-AcceptLicense') -and
        (-not $nonInteractive -or $options['-AcceptLicense'] -cne 'Apache-2.0')) {
        throw 'Use -AcceptLicense Apache-2.0 only with -NonInteractive.'
    }
    if ($nonInteractive -and -not $options.ContainsKey('-AcceptLicense')) {
        [Console]::Error.WriteLine('Installation cancelled. -NonInteractive requires -AcceptLicense Apache-2.0.')
        exit 3
    }

    $setupPath = $options['-SetupPath'] ?? (Join-Path $PSScriptRoot 'xpotato-hub-setup-x64.exe')
    $licensePath = $options['-LicensePath'] ?? (Join-Path $PSScriptRoot 'LICENSE')
    $setup = Get-Item -LiteralPath $setupPath -Force
    $license = Get-Item -LiteralPath $licensePath -Force
    if ($setup -isnot [IO.FileInfo] -or $license -isnot [IO.FileInfo]) {
        throw 'Supply the verified setup executable and its LICENSE as file paths.'
    }

    $utf8 = [Text.UTF8Encoding]::new($false, $true)
    $licenseText = $utf8.GetString([IO.File]::ReadAllBytes($license.FullName))
    $licenseText = $licenseText.Replace("`r`n", "`n").Replace("`r", "`n")
    $sha256 = [Security.Cryptography.SHA256]::Create()
    try {
        $licenseHash = [BitConverter]::ToString($sha256.ComputeHash($utf8.GetBytes($licenseText))).Replace('-', '')
    } finally {
        $sha256.Dispose()
    }
    if ($licenseHash -cne 'CFC7749B96F63BD31C3C42B5C471BF756814053E847C10F3EB003417BC523D30') {
        throw 'The LICENSE file does not match the official Apache License 2.0 text.'
    }

    if (-not $nonInteractive) {
        if ([Console]::IsInputRedirected -or [Console]::IsOutputRedirected -or [Console]::IsErrorRedirected) {
            [Console]::Error.WriteLine('Installation cancelled. Use a terminal or specify -NonInteractive -AcceptLicense Apache-2.0.')
            exit 3
        }
        [Console]::WriteLine($licenseText)
        [Console]::Write('Type yes to accept Apache-2.0 and install Xpotato Hub [default: no]: ')
        if ([Console]::ReadLine() -cne 'yes') {
            [Console]::Error.WriteLine('Installation cancelled.')
            exit 3
        }
    }

    $startInfo = [Diagnostics.ProcessStartInfo]::new($setup.FullName)
    $startInfo.UseShellExecute = $false
    $startInfo.CreateNoWindow = $true
    foreach ($argument in @('/VERYSILENT', '/SUPPRESSMSGBOXES', '/NORESTART', '/ACCEPTLICENSE=Apache-2.0')) {
        $startInfo.ArgumentList.Add($argument)
    }
    if ($options.ContainsKey('-LogPath')) {
        $logPath = $ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($options['-LogPath'])
        $startInfo.ArgumentList.Add("/LOG=$logPath")
    }

    $process = [Diagnostics.Process]::Start($startInfo)
    try {
        $process.WaitForExit()
        $exitCode = $process.ExitCode
    } finally {
        $process.Dispose()
    }
} catch {
    [Console]::Error.WriteLine($_.Exception.Message)
    exit 2
}

exit $exitCode
