[CmdletBinding()]
param([string]$EvidenceTestRoot)

$ErrorActionPreference = 'Stop'
$sampler = Import-Module (Join-Path $PSScriptRoot measure-idle.psm1) -Force -PassThru

& $sampler {
    param([string]$EvidenceTestRoot)

    function Assert-Equal($Actual, $Expected, $Name) {
        if ($Actual -cne $Expected) { throw "$Name expected [$Expected], got [$Actual]" }
    }

    $samples = @(
        foreach ($i in 1..20) {
            [pscustomobject]@{
                Timestamp = $i * 100
                CpuTicks = $i * 50000
                WorkingSetBytes = (21 - $i) * 1MB
                PrivateBytes = if ($i -eq 1) { 7MB }
            }
        }
    )
    $measured = Get-Measurement $samples 100
    Assert-Equal $measured.elapsedSeconds 19 'elapsed seconds'
    Assert-Equal $measured.cpuPercentOneLogicalCore 0.5 'one logical core CPU'
    Assert-Equal $measured.workingSetP95Bytes (19MB) 'nearest-rank p95'
    Assert-Equal $measured.privateBytesP95 (7MB) 'p95 uses available private bytes'
    Assert-Equal $measured.privateBytesSampleCount 1 'private bytes coverage'

    $arguments = @{
        TargetPid = 1234
        ExpectedPath = 'C:\fixture\xpotato-runner.exe'
        ExpectedStart = [datetimeoffset]'2026-01-01T00:00:00Z'
        MeasurementKind = 'healthy-idle'
        DurationSeconds = 1800
        IntervalSeconds = 1
        WaitForSample = { $true }
    }
    $state = @{
        Count = 0
        Frequency = [Diagnostics.Stopwatch]::Frequency
        StopStatus = $null
    }
    $probe = {
        param($Id, $Path, $Start)
        $offset = $state.Count++
        $status = 'ok'
        if ($state.StopStatus -and $offset -eq $state.StopAfter) {
            $status = $state.StopStatus
            if ($status -eq 'process-restarted') { $Start++ }
            if ($status -eq 'process-missing') { $Start = 0 }
        }
        [pscustomobject]@{
            Status = $status
            StartFileTime = $Start
            Timestamp = $offset * $state.Frequency
            CpuTicks = $offset * 50000
            WorkingSetBytes = 50MB
            PrivateBytes = $null
        }
    }.GetNewClosure()
    $report = Invoke-ResourceSampling @arguments -ReadSample $probe
    Assert-Equal $report.status 'completed' 'full run status'
    Assert-Equal $report.sampleLimit 1801 'absolute sample ceiling'
    Assert-Equal $report.sampleCount 1801 'full run count'
    Assert-Equal $report.baselineTarget.met $true 'inclusive targets'
    Assert-Equal $report.measured.privateBytesP95 $null 'unavailable private bytes'
    Assert-Equal ((ConvertTo-Json -InputObject $report -Depth 4 -Compress).Length -lt 2048) $true 'JSON size at sample ceiling'

    foreach ($case in @(
        @{ Probe = 'process-missing'; After = 0; Result = 'process-missing' }
        @{ Probe = 'process-missing'; After = 1; Result = 'process-exited' }
        @{ Probe = 'process-exited'; After = 2; Result = 'process-exited' }
        @{ Probe = 'process-restarted'; After = 1; Result = 'process-restarted' }
        @{ Probe = 'executable-mismatch'; After = 0; Result = 'executable-mismatch' }
    )) {
        $state.Count = 0
        $state.StopStatus = $case.Probe
        $state.StopAfter = $case.After
        $report = Invoke-ResourceSampling @arguments -ReadSample $probe
        Assert-Equal $report.status $case.Result 'identity or exit status'
        Assert-Equal $report.sampleCount $case.After 'excludes rejected samples'
        Assert-Equal $report.baselineTarget.met $null 'incomplete target'
    }
    $state.Count = 0
    $state.StopStatus = $null
    $arguments.WaitForSample = { $state.Count -lt 1 }.GetNewClosure()
    $report = Invoke-ResourceSampling @arguments -ReadSample $probe
    Assert-Equal $report.status 'interrupted' 'controlled interruption'
    Assert-Equal $report.sampleCount 1 'keeps partial measurement'
    Assert-Equal $report.measured.cpuPercentOneLogicalCore $null 'one sample cannot measure CPU'

    $firstRecord = '{"sampleCount":0,"elapsedSeconds":null}'
    $secondRecord = '{"sampleCount":1,"elapsedSeconds":0}'
    Assert-Equal (Get-LastEvidenceRecord $firstRecord) $null 'unterminated first record'
    Assert-Equal (Get-LastEvidenceRecord "$firstRecord`n$secondRecord").sampleCount 0 'valid JSON without newline is ignored'
    Assert-Equal (Get-LastEvidenceRecord "$firstRecord`n$secondRecord`n{").sampleCount 1 'truncated last record'

    if ($EvidenceTestRoot) {
        if (-not [IO.Path]::IsPathFullyQualified($EvidenceTestRoot) -or
            -not [IO.Directory]::Exists($EvidenceTestRoot)) {
            throw 'Supply an existing absolute test scratch directory.'
        }
        $evidenceArgs = $arguments.Clone()
        $evidenceArgs.IntervalSeconds = 5
        $evidenceArgs.ReadSample = {
            $sample = & $probe @args
            $sample.Timestamp *= 5
            $sample.CpuTicks *= 5
            return $sample
        }.GetNewClosure()
        $evidenceArgs.WaitForSample = { $true }
        $state.Count = 0
        $completed = Join-Path $EvidenceTestRoot 'completed'
        Assert-Equal (Read-RunnerIdleEvidence $completed).status 'missing' 'missing run'
        $null = Invoke-EvidencedSampling $completed $evidenceArgs
        $final = Read-RunnerIdleEvidence $completed
        Assert-Equal $final.status 'completed' 'committed aggregate'
        Assert-Equal $final.measured.elapsedSeconds 1800 'committed elapsed time'
        Assert-Equal $final.sampleCount 361 'committed sample count'
        Assert-Equal $final.baselineTarget.met $true 'committed baseline result'
        Assert-Equal (Test-Path (Join-Path $completed 'result.json.tmp')) $false 'no staging file after commit'
        $completeJournal = Join-Path $completed 'progress.jsonl'
        $records = @(Get-Content -LiteralPath $completeJournal)
        Assert-Equal $records.Count 362 'bounded journal including start record'
        $resultPath = Join-Path $completed 'result.json'
        $resultJson = Get-Content -LiteralPath $resultPath -Raw
        Assert-Equal ($resultJson -match 'fixture|executableName|processStart|"pid"|environment|token|credential') $false 'shareable aggregate'
        Assert-Equal (($records -join '') -match 'fixture|"pid"|environment|token|credential') $false 'shareable journal'
        try {
            $null = Invoke-EvidencedSampling $completed $evidenceArgs
            throw 'Expected an existing run to be refused.'
        } catch [IO.IOException] {
            Assert-Equal (Get-Content -LiteralPath $resultPath -Raw) $resultJson 'existing aggregate preserved'
            Assert-Equal ((Get-Content -LiteralPath $completeJournal) -join "`n") ($records -join "`n") 'existing journal preserved'
        }

        foreach ($stopAfter in 0, 1) {
            $state.Count = 0
            $evidenceArgs.WaitForSample = { $state.Count -lt $stopAfter }.GetNewClosure()
            $early = Join-Path $EvidenceTestRoot "early-$stopAfter"
            $null = Invoke-EvidencedSampling $early $evidenceArgs
            $final = Read-RunnerIdleEvidence $early
            Assert-Equal $final.status 'interrupted' 'controlled interruption persists final status'
            Assert-Equal $final.sampleCount $stopAfter 'controlled interruption count'
            Assert-Equal $final.baselineTarget.met $null 'early run has no baseline result'
        }

        $partial = Join-Path $EvidenceTestRoot 'partial'
        $readEvidence = ${function:Read-RunnerIdleEvidence}
        $state.Count = 0
        $evidenceArgs.WaitForSample = {
            if ($state.Count -lt 2) { return $true }
            $live = & $readEvidence $partial
            if ($live.status -eq 'incomplete' -and $live.sampleCount -eq 2) { throw 'fixture abort' }
            throw 'Expected flushed progress while the journal is open.'
        }.GetNewClosure()
        try {
            $null = Invoke-EvidencedSampling $partial $evidenceArgs
            throw 'Expected the sampling abort.'
        } catch {
            if ($_.Exception.Message -ne 'fixture abort') { throw }
        }
        $partialJournal = Join-Path $partial 'progress.jsonl'
        $snapshot = Read-RunnerIdleEvidence $partial
        Assert-Equal $snapshot.elapsedSeconds 5 'elapsed time survives abort'
        Assert-Equal (Test-Path (Join-Path $partial 'result.json')) $false 'abort cannot commit final evidence'
        [IO.File]::WriteAllText((Join-Path $partial 'result.json.tmp'), '{"status":"completed"')
        [IO.File]::AppendAllText($partialJournal, '{"sampleCount":361,"elapsedSeconds":1800}')
        $snapshot = Read-RunnerIdleEvidence $partial
        Assert-Equal $snapshot.status 'incomplete' 'staging file and unterminated tail ignored'
        Assert-Equal $snapshot.sampleCount 2 'last complete record retained'
        Assert-Equal $snapshot.elapsedSeconds 5 'unterminated elapsed value ignored'
    }

    # Use this existing PowerShell process to exercise the real Windows query and timer.
    # No Runner, credentials, network, or child process is needed.
    Import-ProcessCounters
    $self = Get-Process -Id $PID
    $smoke = @{
        TargetPid = $PID
        ExpectedPath = $self.Path
        ExpectedStart = [datetimeoffset]$self.StartTime
        MeasurementKind = 'smoke'
        DurationSeconds = 2
        IntervalSeconds = 1
        ReadSample = { param($Id, $Path, $Start) [Xpotato.RunnerProfiling.ProcessCounters]::Read($Id, $Path, $Start) }
        WaitForSample = ${function:Wait-ForSample}
    }
    $report = Invoke-ResourceSampling @smoke
    Assert-Equal $report.status 'completed' 'Windows collector and timer'
    Assert-Equal ($report.sampleCount -ge 2 -and $report.sampleCount -le 3) $true 'measured smoke sample count'
    Assert-Equal ($report.measured.workingSetP95Bytes -gt 0) $true 'actual Working Set'
    Assert-Equal $report.baselineTarget.met $null 'smoke target'
    ConvertTo-Json -InputObject $report -Depth 4 -Compress

    $report = Measure-RunnerIdle -RunnerPid $PID -RunnerExecutablePath $arguments.ExpectedPath `
        -RunnerStartTime $smoke.ExpectedStart -MeasurementKind smoke -DurationSeconds 1 | ConvertFrom-Json
    Assert-Equal $report.status 'executable-mismatch' 'live Windows executable guard'
    Assert-Equal $report.sampleCount 0 'wrong executable is excluded'

    $report = Measure-RunnerIdle -RunnerPid $PID -RunnerExecutablePath $arguments.ExpectedPath `
        -RunnerStartTime $smoke.ExpectedStart.AddSeconds(-1) -MeasurementKind smoke -DurationSeconds 1 | ConvertFrom-Json
    Assert-Equal $report.status 'process-restarted' 'live Windows creation time guard'
} $EvidenceTestRoot
