[CmdletBinding()]
param(
    [Parameter(Mandatory)][int]$RunnerPid,
    [Parameter(Mandatory)][string]$RunnerExecutablePath,
    [Parameter(Mandatory)][datetimeoffset]$RunnerStartTime,
    [Parameter(Mandatory)][string]$MeasurementKind,
    [Parameter(Mandatory)][string]$EvidenceDirectory,
    [int]$DurationSeconds = 1800,
    [int]$IntervalSeconds = 5
)

$ErrorActionPreference = 'Stop'
Import-Module (Join-Path $PSScriptRoot 'measure-idle.psm1')
$result = Measure-RunnerIdle @PSBoundParameters -NoConsoleInput | ConvertFrom-Json
if ($result.status -ne 'completed') { exit 2 }
