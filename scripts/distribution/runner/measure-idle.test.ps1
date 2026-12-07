$ErrorActionPreference = 'Stop'
$sampler = Import-Module (Join-Path $PSScriptRoot measure-idle.psm1) -Force -PassThru

& $sampler {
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
}
