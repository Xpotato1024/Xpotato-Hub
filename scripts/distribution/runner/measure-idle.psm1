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

function Write-EvidenceRecord([IO.FileStream]$Stream, $Record) {
    $json = ConvertTo-Json -InputObject $Record -Depth 4 -Compress
    $bytes = [Text.Encoding]::UTF8.GetBytes($json + "`n")
    $Stream.Write($bytes, 0, $bytes.Length)
    $Stream.Flush($true)
}

function Invoke-ResourceSampling {
    param(
        [int]$TargetPid, [string]$ExpectedPath, [datetimeoffset]$ExpectedStart,
        [string]$MeasurementKind, [int]$DurationSeconds, [int]$IntervalSeconds,
        [scriptblock]$ReadSample, [scriptblock]$WaitForSample, [bool]$ConsoleInput,
        [IO.FileStream]$ProgressStream
    )
    $frequency = [Diagnostics.Stopwatch]::Frequency
    $expectedStartFileTime = $ExpectedStart.UtcDateTime.ToFileTimeUtc()
    $intervalTicks = $frequency * $IntervalSeconds
    $sampleLimit = 1 + [int][Math]::Ceiling($DurationSeconds / $IntervalSeconds)
    $samples = [Collections.Generic.List[object]]::new($sampleLimit)
    $due = [Diagnostics.Stopwatch]::GetTimestamp()
    $startUtc = [datetimeoffset]::UtcNow
    if ($ProgressStream) {
        $progress = [ordered]@{
            schemaVersion = 1
            measurementKind = $MeasurementKind
            requestedDurationSeconds = $DurationSeconds
            intervalSeconds = $IntervalSeconds
            sampleLimit = $sampleLimit
            sampleCount = 0
            elapsedSeconds = $null
        }
        Write-EvidenceRecord $ProgressStream $progress
    }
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
        if ($ProgressStream) {
            $progress.sampleCount = $samples.Count
            $progress.elapsedSeconds = ($sample.Timestamp - $origin) / $frequency
            Write-EvidenceRecord $ProgressStream $progress
        }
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

function Invoke-EvidencedSampling([string]$EvidenceDirectory, [hashtable]$Sampling) {
    $ErrorActionPreference = 'Stop'
    if (-not [IO.Path]::IsPathFullyQualified($EvidenceDirectory)) {
        throw 'Supply an absolute evidence directory path.'
    }
    $path = [IO.Path]::TrimEndingDirectorySeparator([IO.Path]::GetFullPath($EvidenceDirectory))
    if (-not [IO.Directory]::Exists([IO.Path]::GetDirectoryName($path))) {
        throw 'The evidence parent directory must already exist.'
    }
    $null = New-Item -ItemType Directory -Path $path -ErrorAction Stop
    # Even if two directory creation attempts race, only one writer can claim the journal.
    $progress = [IO.File]::Open((Join-Path $path 'progress.jsonl'), 'CreateNew', 'Write', 'Read')
    try {
        $report = Invoke-ResourceSampling @Sampling -ProgressStream $progress
    } finally {
        $progress.Dispose()
    }

    $stagedPath = Join-Path $path 'result.json.tmp'
    $staged = [IO.File]::Open($stagedPath, 'CreateNew', 'Write', 'None')
    try {
        Write-EvidenceRecord $staged ([ordered]@{
            schemaVersion = 1
            status = $report.status
            measurementKind = $report.measurementKind
            startedUtc = $report.startedUtc
            endedUtc = $report.endedUtc
            requestedDurationSeconds = $report.requestedDurationSeconds
            intervalSeconds = $report.intervalSeconds
            sampleLimit = $report.sampleLimit
            sampleCount = $report.sampleCount
            win32Error = $report.win32Error
            measured = $report.measured
            baselineTarget = $report.baselineTarget
        })
    } finally {
        $staged.Dispose()
    }
    [IO.File]::Move($stagedPath, (Join-Path $path 'result.json'))
    return $report
}

function Get-LastEvidenceRecord([string]$Content) {
    $end = $Content.LastIndexOf("`n")
    if ($end -le 0) { return $null }
    $start = $Content.LastIndexOf("`n", $end - 1) + 1
    ConvertFrom-Json -InputObject $Content.Substring($start, $end - $start) -ErrorAction Stop
}

function Read-RunnerIdleEvidence {
    [CmdletBinding()]
    param([Parameter(Mandatory)][string]$EvidenceDirectory)

    $ErrorActionPreference = 'Stop'
    $resultPath = Join-Path $EvidenceDirectory 'result.json'
    if (Test-Path -LiteralPath $resultPath -PathType Leaf -ErrorAction Stop) {
        return Get-Content -LiteralPath $resultPath -Raw -ErrorAction Stop | ConvertFrom-Json -ErrorAction Stop
    }
    $progressPath = Join-Path $EvidenceDirectory 'progress.jsonl'
    $latest = $null
    if (Test-Path -LiteralPath $progressPath -PathType Leaf -ErrorAction Stop) {
        $journal = [IO.File]::Open($ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($progressPath),
            'Open', 'Read', 'ReadWrite')
        try {
            $reader = [IO.StreamReader]::new($journal, [Text.Encoding]::UTF8, $false, 4096, $true)
            try {
                $content = $reader.ReadToEnd()
            } finally {
                $reader.Dispose()
            }
        } finally {
            $journal.Dispose()
        }
        $latest = Get-LastEvidenceRecord $content
    }
    if ($null -eq $latest) { return [pscustomobject]@{ status = 'missing' } }
    $latest | Add-Member -NotePropertyName status -NotePropertyValue 'incomplete' -PassThru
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
        [ValidateRange(1, 60)][int]$IntervalSeconds = 5,
        [ValidateNotNullOrEmpty()][string]$EvidenceDirectory,
        [switch]$NoConsoleInput
    )
    if (-not $IsWindows) { throw 'Windows PowerShell 7 is required.' }
    if (-not [IO.Path]::IsPathFullyQualified($RunnerExecutablePath) -or
        [IO.Path]::GetFileName($RunnerExecutablePath) -ine 'xpotato-runner.exe') {
        throw 'Supply the absolute path of xpotato-runner.exe.'
    }
    $expectedPath = [IO.Path]::GetFullPath($RunnerExecutablePath)
    if ($expectedPath.Length -ge 32768) { throw 'The executable path exceeds the Windows path limit.' }
    Import-ProcessCounters
    $consoleInput = -not $NoConsoleInput -and -not [Console]::IsInputRedirected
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
        $sampling = @{
            TargetPid = $RunnerPid
            ExpectedPath = $expectedPath
            ExpectedStart = $RunnerStartTime
            MeasurementKind = $MeasurementKind
            DurationSeconds = $DurationSeconds
            IntervalSeconds = $IntervalSeconds
            ConsoleInput = $consoleInput
            ReadSample = { param($Id, $Path, $Start) [Xpotato.RunnerProfiling.ProcessCounters]::Read($Id, $Path, $Start) }
            WaitForSample = ${function:Wait-ForSample}
        }
        $report = if ($PSBoundParameters.ContainsKey('EvidenceDirectory')) {
            Invoke-EvidencedSampling $EvidenceDirectory $sampling
        } else {
            Invoke-ResourceSampling @sampling
        }
        ConvertTo-Json -InputObject $report -Depth 4 -Compress
    } finally {
        if ($consoleInput) { [Console]::TreatControlCAsInput = $previousControlC }
    }
}

Export-ModuleMember -Function Measure-RunnerIdle, Read-RunnerIdleEvidence
