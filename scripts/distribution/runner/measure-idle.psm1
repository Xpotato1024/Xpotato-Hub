Set-StrictMode -Version Latest

function Get-NearestRankP95($Values) {
    if ($Values.Count -eq 0) { return $null }
    $sorted = @($Values | Sort-Object)
    return $sorted[[int][Math]::Ceiling(0.95 * $sorted.Count) - 1]
}

function Get-Measurement($Samples, [long]$Frequency) {
    if ($Samples.Count -eq 0) { return $null }
    $first = $Samples[0]
    $last = $Samples[$Samples.Count - 1]
    $seconds = ($last.Timestamp - $first.Timestamp) / $Frequency
    $cpuPercent = $null
    if ($seconds -gt 0) {
        $cpuPercent = 100 * ($last.CpuTicks - $first.CpuTicks) / [TimeSpan]::TicksPerSecond / $seconds
    }
    $privateBytes = @(
        foreach ($sample in $Samples) {
            if ($null -ne $sample.PrivateBytes) { $sample.PrivateBytes }
        }
    )
    return [ordered]@{
        elapsedSeconds = $seconds
        cpuPercentOneLogicalCore = $cpuPercent
        workingSetP95Bytes = Get-NearestRankP95 @($Samples | ForEach-Object WorkingSetBytes)
        privateBytesP95 = Get-NearestRankP95 $privateBytes
        privateBytesSampleCount = $privateBytes.Count
    }
}

function Wait-ForSample([long]$Due, [bool]$ConsoleInput) {
    do {
        if ($ConsoleInput -and [Console]::KeyAvailable) {
            $key = [Console]::ReadKey($true)
            if ($key.KeyChar -eq [char]3 -or $key.Key -eq [ConsoleKey]::Q) { return $false }
        }
        $remaining = ($Due - [Diagnostics.Stopwatch]::GetTimestamp()) * 1000.0 / [Diagnostics.Stopwatch]::Frequency
        if ($remaining -le 0) { return $true }
        if ($ConsoleInput) { $remaining = [Math]::Min(200, $remaining) }
        Start-Sleep -Milliseconds ([int][Math]::Ceiling($remaining))
    } while ($true)
}

function Invoke-ResourceSampling {
    param(
        [int]$TargetPid, [string]$ExpectedPath, [datetimeoffset]$ExpectedStart,
        [string]$MeasurementKind, [int]$DurationSeconds, [int]$IntervalSeconds,
        [scriptblock]$ReadSample, [scriptblock]$WaitForSample, [bool]$ConsoleInput
    )
    $frequency = [Diagnostics.Stopwatch]::Frequency
    $expectedStartFileTime = $ExpectedStart.UtcDateTime.ToFileTimeUtc()
    $intervalTicks = $frequency * $IntervalSeconds
    $sampleLimit = 1 + [int][Math]::Ceiling($DurationSeconds / $IntervalSeconds)
    $samples = [Collections.Generic.List[object]]::new($sampleLimit)
    $due = [Diagnostics.Stopwatch]::GetTimestamp()
    $startUtc = [datetimeoffset]::UtcNow
    $status = 'sample-limit'
    $observedStart = $null
    $errorCode = $null
    for ($index = 0; $index -lt $sampleLimit; $index++) {
        if (-not (& $WaitForSample $due $ConsoleInput)) {
            $status = 'interrupted'
            break
        }
        try {
            $sample = & $ReadSample $TargetPid $ExpectedPath $expectedStartFileTime
        } catch [ComponentModel.Win32Exception] {
            $status = 'query-failed'
            $errorCode = $_.Exception.GetBaseException().NativeErrorCode
            break
        }
        if ($sample.StartFileTime -gt 0) {
            $observedStart = [datetime]::FromFileTimeUtc($sample.StartFileTime).ToString('o')
        }
        if ($sample.Status -ne 'ok') {
            $status = $sample.Status
            if ($status -eq 'process-missing' -and $samples.Count -gt 0) { $status = 'process-exited' }
            break
        }
        if ($samples.Count -gt 0 -and
            ($sample.Timestamp -le $samples[$samples.Count - 1].Timestamp -or
             $sample.CpuTicks -lt $samples[$samples.Count - 1].CpuTicks)) {
            $status = 'invalid-counters'
            break
        }
        $samples.Add($sample)
        $origin = $samples[0].Timestamp
        $deadline = $origin + $frequency * $DurationSeconds
        if ($sample.Timestamp -ge $deadline) {
            $status = 'completed'
            break
        }
        # Skip elapsed sampling slots when the host is delayed, and always include the deadline.
        $nextSlot = 1 + [long][Math]::Floor(($sample.Timestamp - $origin) / $intervalTicks)
        $due = [Math]::Min($deadline, $origin + $nextSlot * $intervalTicks)
    }
    $endUtc = [datetimeoffset]::UtcNow
    $measured = Get-Measurement $samples $frequency
    $workingSetTarget = 50MB
    $cpuTarget = 0.5
    $meetsTarget = $null
    if ($MeasurementKind -eq 'healthy-idle' -and $DurationSeconds -eq 1800 -and
        $status -eq 'completed' -and $samples.Count -eq $sampleLimit) {
        $meetsTarget = $measured.workingSetP95Bytes -le $workingSetTarget -and
            $measured.cpuPercentOneLogicalCore -le $cpuTarget
    }
    return [ordered]@{
        schemaVersion = 1
        status = $status
        measurementKind = $MeasurementKind
        pid = $TargetPid
        expectedExecutableName = [IO.Path]::GetFileName($ExpectedPath)
        expectedProcessStartUtc = $ExpectedStart.UtcDateTime.ToString('o')
        lastObservedProcessStartUtc = $observedStart
        startedUtc = $startUtc.UtcDateTime.ToString('o')
        endedUtc = $endUtc.UtcDateTime.ToString('o')
        requestedDurationSeconds = $DurationSeconds
        intervalSeconds = $IntervalSeconds
        sampleLimit = $sampleLimit
        sampleCount = $samples.Count
        win32Error = $errorCode
        measured = $measured
        baselineTarget = [ordered]@{
            durationSeconds = 1800
            workingSetP95Bytes = $workingSetTarget
            cpuPercentOneLogicalCore = $cpuTarget
            met = $meetsTarget
        }
    }
}

function Import-ProcessCounters {
    if (-not ('Xpotato.RunnerProfiling.ProcessCounters' -as [type])) {
        Add-Type -Path (Join-Path $PSScriptRoot ProcessCounters.cs) -ErrorAction Stop
    }
}

function Measure-RunnerIdle {
    [CmdletBinding()]
    param(
        [Parameter(Mandatory)][ValidateRange(1, 2147483647)][int]$RunnerPid,
        [Parameter(Mandatory)][string]$RunnerExecutablePath,
        [Parameter(Mandatory)][datetimeoffset]$RunnerStartTime,
        [Parameter(Mandatory)][ValidateSet('healthy-idle', 'reconnect', 'smoke')][string]$MeasurementKind,
        [ValidateRange(1, 1800)][int]$DurationSeconds = 1800,
        [ValidateRange(1, 60)][int]$IntervalSeconds = 5
    )
    if (-not $IsWindows) { throw 'Windows PowerShell 7 is required.' }
    if (-not [IO.Path]::IsPathFullyQualified($RunnerExecutablePath) -or
        [IO.Path]::GetFileName($RunnerExecutablePath) -ine 'xpotato-runner.exe') {
        throw 'Supply the absolute path of xpotato-runner.exe.'
    }
    $expectedPath = [IO.Path]::GetFullPath($RunnerExecutablePath)
    if ($expectedPath.Length -ge 32768) { throw 'The executable path exceeds the Windows path limit.' }
    Import-ProcessCounters
    $consoleInput = -not [Console]::IsInputRedirected
    $previousControlC = $false
    if ($consoleInput) {
        try {
            $previousControlC = [Console]::TreatControlCAsInput
            [Console]::TreatControlCAsInput = $true
        } catch [IO.IOException], [InvalidOperationException] {
            $consoleInput = $false
        }
    }
    try {
        $report = Invoke-ResourceSampling -TargetPid $RunnerPid -ExpectedPath $expectedPath `
            -ExpectedStart $RunnerStartTime -MeasurementKind $MeasurementKind `
            -DurationSeconds $DurationSeconds -IntervalSeconds $IntervalSeconds -ConsoleInput $consoleInput `
            -ReadSample { param($Id, $Path, $Start) [Xpotato.RunnerProfiling.ProcessCounters]::Read($Id, $Path, $Start) } `
            -WaitForSample ${function:Wait-ForSample}
        ConvertTo-Json -InputObject $report -Depth 4 -Compress
    } finally {
        if ($consoleInput) { [Console]::TreatControlCAsInput = $previousControlC }
    }
}

Export-ModuleMember -Function Measure-RunnerIdle
