param([ValidateSet('start','stop','status')][string]$Action = 'status')
$ErrorActionPreference = 'Stop'
$root = [System.IO.Path]::GetFullPath((Join-Path $PSScriptRoot '..'))
$registry = Join-Path $root 'runtime/processes.json'
$config = Get-Content -LiteralPath (Join-Path $root 'runtime/config/tailnet-view.json') -Raw -Encoding utf8 | ConvertFrom-Json
if($Action -eq 'status') { if(Test-Path -LiteralPath $registry) { Get-Content -LiteralPath $registry -Raw -Encoding utf8 } else { Write-Output 'No process record' }; exit }
if($Action -eq 'stop') {
  if(-not (Test-Path -LiteralPath $registry)) { throw 'No process record; do not stop unrelated processes' }
  $record = Get-Content -LiteralPath $registry -Raw -Encoding utf8 | ConvertFrom-Json
  foreach($entry in $record.processes) {
    $p = Get-CimInstance Win32_Process -Filter "ProcessId=$($entry.pid)"
    if($null -eq $p) { Write-Output "Already stopped: $($entry.role)"; continue }
    if($p.Name -ne 'node.exe' -or $p.CommandLine.IndexOf($entry.script,[StringComparison]::OrdinalIgnoreCase) -lt 0 -or -not $entry.script.StartsWith($root + '\',[StringComparison]::OrdinalIgnoreCase)) { throw "PID ownership differs: $($entry.role); not stopped" }
    try { Stop-Process -Id $entry.pid -Force } catch { if(Get-Process -Id $entry.pid -ErrorAction SilentlyContinue) { throw } }
    Write-Output "Stopped $($entry.role) PID $($entry.pid)"
  }
  exit
}
Set-Location -LiteralPath $root
& node scripts/data.mjs validate
if($LASTEXITCODE -ne 0) { throw 'Data validation failed' }
foreach($port in @(4317,[int]$config.listenPort)) { if(netstat -ano -p tcp | Select-String -Pattern ":$port\s" | Where-Object {$_.Line -match 'LISTENING'}) { throw "Port $port occupied; stop only recorded own process first" } }
$logs = Join-Path $root 'runtime/logs'
[System.IO.Directory]::CreateDirectory($logs) | Out-Null
$node = (Get-Command node.exe).Source
$items = @(
  @{role='local';script=(Join-Path $root 'server.mjs');port=4317;args=@((Join-Path $root 'server.mjs'))},
  @{role='view';script=(Join-Path $root 'tailnet-view.mjs');port=[int]$config.listenPort;args=@((Join-Path $root 'tailnet-view.mjs'),(Join-Path $root 'runtime/config/tailnet-view.json'),'--approved-direct-readonly')}
)
$record = [ordered]@{startedAt=[DateTime]::UtcNow.ToString('o');root=$root;url="http://$($config.listenIP):$($config.listenPort)/";readOnly=$true;processes=@()}
foreach($item in $items) {
  $p = Start-Process -FilePath $node -ArgumentList $item.args -WorkingDirectory $root -WindowStyle Hidden -RedirectStandardOutput (Join-Path $logs "$($item.role).stdout.log") -RedirectStandardError (Join-Path $logs "$($item.role).stderr.log") -PassThru
  $record.processes += [ordered]@{role=$item.role;pid=$p.Id;script=$item.script;port=$item.port}
  [System.IO.File]::WriteAllText($registry,($record | ConvertTo-Json -Depth 5)+"`n",[System.Text.UTF8Encoding]::new($false))
}
$record | ConvertTo-Json -Depth 5
