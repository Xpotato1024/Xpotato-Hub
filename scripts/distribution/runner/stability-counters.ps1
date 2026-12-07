param(
    [Parameter(Mandatory)][ValidateRange(0, 2147483647)][int]$RunnerPid,
    [Parameter(Mandatory)][string]$RunnerPath,
    [Parameter(Mandatory)][string]$WorkerPath
)

$ErrorActionPreference = 'Stop'
$privateBytes = $null
$startFileTime = $null
if ($RunnerPid -gt 0) {
    $runner = [Diagnostics.Process]::GetProcessById($RunnerPid)
    try {
        # Keep the same process handle open while comparing identity and reading counters.
        $null = $runner.Handle
        if ($runner.HasExited -or $runner.MainModule.FileName -ine $RunnerPath) { throw 'Runner identity changed' }
        $startFileTime = $runner.StartTime.ToFileTimeUtc().ToString()
        $privateBytes = $runner.PrivateMemorySize64
        if ($runner.HasExited) { throw 'Runner exited during sampling' }
    } finally {
        $runner.Dispose()
    }
}

$workers = [Diagnostics.Process]::GetProcessesByName([IO.Path]::GetFileNameWithoutExtension($WorkerPath))
try {
    $owned = @(foreach ($worker in $workers) {
        $null = $worker.Handle
        if (-not $worker.HasExited -and $worker.MainModule.FileName -ieq $WorkerPath) { $worker.Id }
    })
    ConvertTo-Json -Compress -InputObject @{ privateBytes = $privateBytes; startFileTime = $startFileTime; ownedChildren = $owned }
} finally {
    foreach ($worker in $workers) { $worker.Dispose() }
}
