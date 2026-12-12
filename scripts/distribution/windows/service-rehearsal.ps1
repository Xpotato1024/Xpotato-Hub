[CmdletBinding()]
param(
    [Parameter(Mandatory)][string]$WorkRoot,
    [Parameter(Mandatory)][string]$HubExe,
    [Parameter(Mandatory)][string]$ServiceExe,
    [Parameter(Mandatory)][string]$VerifierExe,
    [Parameter(Mandatory)][string]$FixturePath,
    [Parameter(Mandatory)][string]$HostedRunnerLabel,
    [Parameter(Mandatory)][switch]$HostedServiceRehearsal
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'
trap { throw 'Service rehearsal failed. See the elapsed stage markers.' }
$pathComparison = [StringComparison]::Ordinal

if (-not $HostedServiceRehearsal -or $HostedRunnerLabel -cne 'windows-2025' -or
    $env:GITHUB_ACTIONS -cne 'true' -or $env:HUB_GUI_CONSENT_RUNNER -cne 'github-hosted' -or
    $env:RUNNER_ENVIRONMENT -cne 'github-hosted' -or
    $env:GITHUB_WORKFLOW_REF -cnotmatch '\AXpotato1024/Xpotato-Hub/\.github/workflows/windows-installer\.yml@refs/(?:heads|tags|pull)/[^\s@]+\z' -or
    $env:GITHUB_EVENT_NAME -cne 'pull_request' -or $env:GITHUB_REPOSITORY_OWNER -cne 'Xpotato1024' -or
    $env:GITHUB_REPOSITORY -cne 'Xpotato1024/Xpotato-Hub' -or
    [Environment]::OSVersion.Platform -ne 'Win32NT' -or
    [Runtime.InteropServices.RuntimeInformation]::OSArchitecture -ne 'X64' -or
    [Runtime.InteropServices.RuntimeInformation]::ProcessArchitecture -ne 'X64') {
    throw 'An opted-in Xpotato-Hub pull_request on the Windows x64 hosted runner is required.'
}
$identity = [Security.Principal.WindowsIdentity]::GetCurrent()
try {
    $runnerSid = $identity.User
    if (-not [Security.Principal.WindowsPrincipal]::new($identity).IsInRole(
            [Security.Principal.WindowsBuiltInRole]::Administrator)) {
        throw 'An elevated administrator token is required.'
    }
} finally { $identity.Dispose() }
$os = Get-CimInstance Win32_OperatingSystem -OperationTimeoutSec 5
if ($os.ProductType -ne 3 -or $os.Version -notlike '10.0.*' -or
    [int]$os.BuildNumber -ne 26100) {
    throw 'Windows Server 2025 is required.'
}

function Assert-NormalPath([string]$Path, [bool]$Directory) {
    if ($Path -cnotmatch '^[A-Za-z]:\\' -or $Path.Substring(2) -match '[:/"~*?]|[. ](?:\\|$)' -or
        -not [string]::Equals([IO.Path]::GetFullPath($Path), $Path, $pathComparison)) {
        throw "Expected a canonical local path: $Path"
    }
    $item = Get-Item -LiteralPath $Path -Force
    if (-not [string]::Equals($item.FullName, $Path, $pathComparison) -or $item.PSIsContainer -ne $Directory -or
        ($item.Attributes -band [IO.FileAttributes]'ReparsePoint,Device')) {
        throw "Unexpected path type or alias: $Path"
    }
    $parent = if ($Directory) { $item.Parent } else { $item.Directory }
    while ($null -ne $parent) {
        if ([IO.File]::GetAttributes($parent.FullName) -band [IO.FileAttributes]'ReparsePoint,Device') {
            throw "Unsafe ancestor: $($parent.FullName)"
        }
        $parent = $parent.Parent
    }
}

function Assert-Absent([string]$Path) {
    try { $null = [IO.File]::GetAttributes($Path) }
    catch [IO.FileNotFoundException] { return }
    catch [IO.DirectoryNotFoundException] { return }
    throw "Path already exists: $Path"
}

$runnerTemp = $env:RUNNER_TEMP
Assert-NormalPath $runnerTemp $true
Assert-NormalPath $WorkRoot $true
if (-not [string]::Equals([IO.Path]::GetDirectoryName($WorkRoot), $runnerTemp, $pathComparison) -or
    [IO.Path]::GetFileName($WorkRoot) -cnotmatch '\Ahub-installer-[0-9a-f]{32}\z' -or
    (Get-Acl -LiteralPath $WorkRoot).GetOwner([Security.Principal.SecurityIdentifier]) -notin @($runnerSid, [Security.Principal.SecurityIdentifier]::new('S-1-5-32-544'))) {
    throw 'WorkRoot must be a runner-owned direct directory of RUNNER_TEMP.'
}
$inputs = [ordered]@{
    'setup output\xpotato-hub.exe' = $HubExe
    'setup output\hub-service-build\HubService.exe' = $ServiceExe
    'setup output\hub-service-build\VerifyHubService.exe' = $VerifierExe
    'sea-acceptance-tasks.json' = $FixturePath
}
foreach ($relative in $inputs.Keys) {
    $inputPath = $inputs[$relative]
    if (-not [string]::Equals($inputPath, (Join-Path $WorkRoot $relative), $pathComparison)) {
        throw 'Unexpected installer rehearsal input location.'
    }
    Assert-NormalPath $inputPath $false
}

function Get-Sha([string]$Path) {
    Assert-NormalPath $Path $false
    (Get-FileHash -LiteralPath $Path -Algorithm SHA256).Hash
}

$fixtureIds = @('mcp-fixture-allow', 'mcp-fixture-deny')
$fixtureTimestamp = '2026-12-05T00:00:00.000Z'
$fixture = [ordered]@{
    schemaVersion = 1
    revision = 1
    seededAt = $fixtureTimestamp
    updatedAt = $fixtureTimestamp
    sourceNote = 'synthetic'
    sourceThread = 'https://example.invalid/'
    tasks = @(foreach ($id in $fixtureIds) {
        [ordered]@{
            id = $id
            title = 'fixture'
            owner = 'fixture'
            project = 'fixture'
            status = '準備済'
            nextAction = 'fixture'
            updatedAt = $fixtureTimestamp
            deadline = $null
            sourceUrl = $null
            progressThread = $null
            progressRef = $null
            verifiedAt = $null
            completionNote = ''
            notes = ''
        }
    })
    history = @()
}

function Assert-FixtureValue($Actual, $Expected) {
    switch ($Actual.ValueKind) {
        'Object' {
            if ($Expected -isnot [Collections.IDictionary]) { throw 'Unexpected fixture object.' }
            $seen = [Collections.Generic.HashSet[string]]::new([StringComparer]::Ordinal)
            foreach ($property in $Actual.EnumerateObject()) {
                if (-not $seen.Add($property.Name) -or $property.Name -cnotin @($Expected.Keys)) {
                    throw 'Unexpected or duplicate fixture field.'
                }
                Assert-FixtureValue $property.Value ($Expected[$property.Name])
            }
            if ($seen.Count -ne $Expected.Count) { throw 'Missing fixture field.' }
        }
        'Array' {
            if ($Expected -isnot [array] -or $Actual.GetArrayLength() -ne $Expected.Length) {
                throw 'Unexpected fixture array.'
            }
            $index = 0
            foreach ($element in $Actual.EnumerateArray()) {
                Assert-FixtureValue $element ($Expected[$index])
                $index++
            }
        }
        'String' {
            if ($Expected -isnot [string] -or $Actual.GetString() -cne $Expected) { throw 'Unexpected fixture string.' }
        }
        'Number' {
            if ($Expected -isnot [int] -or $Actual.GetRawText() -cne [string]$Expected) { throw 'Unexpected fixture number.' }
        }
        'Null' {
            if ($null -ne $Expected) { throw 'Unexpected fixture null.' }
        }
        default { throw 'Unexpected fixture value.' }
    }
}

$inputBytes = [IO.File]::ReadAllBytes($FixturePath)
$fixtureHash = [Convert]::ToHexString([Security.Cryptography.SHA256]::HashData($inputBytes))
$fixtureJson = [Text.UTF8Encoding]::new($false, $true).GetString($inputBytes)
$document = [Text.Json.JsonDocument]::Parse($fixtureJson)
try { Assert-FixtureValue $document.RootElement $fixture }
finally { $document.Dispose() }
if ((Get-Sha $FixturePath) -cne $fixtureHash) { throw 'Fixture changed during validation.' }
$hubHash = Get-Sha $HubExe
$wrapperHash = Get-Sha $ServiceExe
$verifierHash = Get-Sha $VerifierExe

$serviceName = 'XpotatoHub'
$account = 'NT SERVICE\XpotatoHub'
$port = 4317
$installBase = [Environment]::GetFolderPath('ProgramFiles')
$dataBase = [Environment]::GetFolderPath('CommonApplicationData')
Assert-NormalPath $installBase $true
Assert-NormalPath $dataBase $true
$installParent = Join-Path $installBase 'Xpotato'
$dataParent = Join-Path $dataBase 'Xpotato'
$install = Join-Path $installParent 'hub'
if ($install -cne 'C:\Program Files\Xpotato\hub') {
    throw 'The install directory must match the packaged Hub service proof path.'
}
$data = Join-Path $dataParent 'hub'
$temp = Join-Path $data 'temp'
$hub = Join-Path $install 'xpotato-hub.exe'
$wrapper = Join-Path $install 'HubService.exe'
$verifier = Join-Path $install 'VerifyHubService.exe'
$ledger = Join-Path $data 'tasks.json'
$runId = [guid]::NewGuid().ToString('N')
$scratch = Join-Path $WorkRoot "service-rehearsal-$runId"
$backup = Join-Path $scratch 'tasks.backup.json'
$displayName = "XpotatoHub rehearsal $runId"
$imagePath = '"' + $wrapper + '"'

function Get-RehearsalService {
    Get-CimInstance Win32_Service -OperationTimeoutSec 5 -Filter "Name='$serviceName'"
}

function Assert-FreePorts {
    $listeners = [Net.NetworkInformation.IPGlobalProperties]::GetIPGlobalProperties().GetActiveTcpListeners()
    if ($listeners.Port -contains $port) {
        throw 'A fixed Hub port is already listening.'
    }
}

Assert-Absent $scratch
Assert-Absent $installParent
Assert-Absent $dataParent
if (Get-RehearsalService) { throw 'XpotatoHub already exists.' }
Assert-FreePorts

$directories = [Collections.Generic.List[string]]::new()
$serviceCreateAttempted = $false

function Invoke-Stage([string]$Name, [scriptblock]$Action) {
    $timer = [Diagnostics.Stopwatch]::StartNew()
    try { & $Action }
    finally { Write-Host "$Name elapsedMs=$($timer.ElapsedMilliseconds)" }
}

# CreateDirectoryW fails if the path already exists.
Add-Type -TypeDefinition @"
using System.Runtime.InteropServices;
namespace XpotatoHub.Rehearsal {
    public static class NativeDirectory {
        [DllImport("kernel32.dll", CharSet = CharSet.Unicode, ExactSpelling = true, SetLastError = true)]
        [return: MarshalAs(UnmanagedType.Bool)]
        public static extern bool CreateDirectoryW(string path, System.IntPtr securityAttributes);
    }
}
"@

function Get-ComparableDescriptor([Security.AccessControl.RawSecurityDescriptor]$Descriptor) {
    # 保護 DACL の自動継承済みフラグだけを比較対象から除く。
    $protected = [Security.AccessControl.ControlFlags]::DiscretionaryAclProtected
    $autoInherited = [Security.AccessControl.ControlFlags]::DiscretionaryAclAutoInherited
    if ($Descriptor.ControlFlags -band $protected) {
        $Descriptor.SetFlags($Descriptor.ControlFlags -band (-bnot $autoInherited))
    }
    $bytes = [byte[]]::new($Descriptor.BinaryLength)
    $Descriptor.GetBinaryForm($bytes, 0)
    [Convert]::ToBase64String($bytes)
}

function New-OwnedDirectory([string]$Path, [string]$ServiceRights) {
    Assert-NormalPath ([IO.Path]::GetDirectoryName($Path)) $true
    Assert-Absent $Path
    if (-not [XpotatoHub.Rehearsal.NativeDirectory]::CreateDirectoryW($Path, [IntPtr]::Zero)) {
        throw 'Exclusive creation of a rehearsal directory failed.'
    }
    $directories.Add($Path)
    Assert-NormalPath $Path $true
    $marker = Join-Path $Path ".rehearsal-$runId"
    $stream = [IO.File]::Open($marker, 'CreateNew', 'Write', 'None')
    try {
        $markerBytes = [Text.Encoding]::ASCII.GetBytes($runId)
        $stream.Write($markerBytes, 0, $markerBytes.Length)
    } finally { $stream.Dispose() }
    if ($ServiceRights) {
        $sections = [Security.AccessControl.AccessControlSections]'Owner, Group, Access'
        $sid = 'S-1-5-80-2146242313-32785250-2370872929-4137914554-311044455'
        $sddl = "O:BAG:SYD:P(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)(A;OICI;${ServiceRights};;;$sid)"
        $expected = [Security.AccessControl.RawSecurityDescriptor]::new($sddl)
        try {
            $acl = Get-Acl -LiteralPath $Path
            $acl.SetSecurityDescriptorSddlForm($sddl, $sections)
            Set-Acl -LiteralPath $Path -AclObject $acl

            $readBack = Get-Acl -LiteralPath $Path
            $actual = [Security.AccessControl.RawSecurityDescriptor]::new(
                $readBack.GetSecurityDescriptorSddlForm($sections))
            if ((Get-ComparableDescriptor $actual) -cne (Get-ComparableDescriptor $expected)) {
                throw 'The directory security descriptor differs from the requested descriptor.'
            }
        } catch {
            Write-Warning "Could not set or verify the rehearsal directory owner (BA), group (SY), and protected DACL for '$Path'. $_"
            throw
        }
    }
}

function Copy-OwnedFile([string]$Source, [string]$Destination, [string]$Sha) {
    Assert-NormalPath ([IO.Path]::GetDirectoryName($Destination)) $true
    if ((Get-Sha $Source) -cne $Sha) { throw "Input changed: $Source" }
    $inputStream = [IO.File]::OpenRead($Source)
    try {
        $outputStream = [IO.File]::Open($Destination, 'CreateNew', 'Write', 'None')
        try { $inputStream.CopyTo($outputStream) }
        finally { $outputStream.Dispose() }
    } finally { $inputStream.Dispose() }
    if ((Get-Sha $Destination) -cne $Sha) { throw 'Staged input hash differs.' }
}

function Copy-OwnedExecutable([string]$Source, [string]$Destination, [string]$Sha) {
    if (-not (($Destination -ceq $hub -and $Source -ceq $HubExe -and $Sha -ceq $hubHash) -or
        ($Destination -ceq $wrapper -and $Source -ceq $ServiceExe -and $Sha -ceq $wrapperHash) -or
        ($Destination -ceq $verifier -and $Source -ceq $VerifierExe -and $Sha -ceq $verifierHash))) {
        throw 'Unexpected staged executable.'
    }
    Copy-OwnedFile $Source $Destination $Sha
    $ba = [Security.Principal.SecurityIdentifier]::new('S-1-5-32-544')
    $system = [Security.Principal.SecurityIdentifier]::new('S-1-5-18')
    $owner = (Get-Acl -LiteralPath $Destination).GetOwner([Security.Principal.SecurityIdentifier])
    if ($owner -eq $runnerSid -and $owner -ne $ba -and $owner -ne $system) {
        $ownerOnly = [Security.AccessControl.FileSecurity]::new()
        $ownerOnly.SetOwner($ba)
        [Security.AccessControl.FileSystemAclExtensions]::SetAccessControl([IO.FileInfo]::new($Destination), $ownerOnly)
    } elseif ($owner -ne $ba -and $owner -ne $system) {
        throw 'Unexpected staged executable owner.'
    }
    $owner = (Get-Acl -LiteralPath $Destination).GetOwner([Security.Principal.SecurityIdentifier])
    if (($owner -ne $ba -and $owner -ne $system) -or (Get-Sha $Destination) -cne $Sha) {
        throw 'Staged executable owner or hash verification failed.'
    }
}

function Assert-OwnedService($Service) {
    if ($null -eq $service -or $service.Name -cne $serviceName -or $service.DisplayName -cne $displayName -or
        $service.StartName -cne $account -or $service.PathName -cne $imagePath) {
        throw 'SCM registration cannot be attributed to this rehearsal.'
    }
}

function Get-OwnedService {
    $service = Get-RehearsalService
    Assert-OwnedService $service
    $service
}

function Assert-Ledger {
    if ((Get-Sha $ledger) -cne $fixtureHash -or (Get-Sha $backup) -cne $fixtureHash) {
        throw 'The staged ledger or independent backup changed.'
    }
}

function Set-OwnedServiceStatus([string]$Method, [ServiceProcess.ServiceControllerStatus]$Status) {
    $owned = Get-OwnedService
    if ($owned.State -ne [string]$Status) {
        # A pending stop already has an SCM request in flight.
        if ($Method -ne 'StopService' -or $owned.State -ne 'Stop Pending') {
            $result = Invoke-CimMethod -OperationTimeoutSec 5 -InputObject $owned -MethodName $Method
            if ($result.ReturnValue -ne 0) { throw 'SCM transition request failed.' }
        }
        $controller = [ServiceProcess.ServiceController]::new($serviceName)
        try { $controller.WaitForStatus($Status, [TimeSpan]::FromSeconds(20)) }
        finally { $controller.Dispose() }
    }
    $current = Get-OwnedService
    if ($current.State -ne [string]$Status) { throw 'The owned service did not reach the expected state.' }
    $current
}

function Start-AndCheckHub {
    Assert-FreePorts
    $null = Get-OwnedService
    if ((Get-Sha $wrapper) -cne $wrapperHash -or (Get-Sha $hub) -cne $hubHash -or
        (Get-Sha $verifier) -cne $verifierHash) {
        throw 'The staged executable changed.'
    }
    $service = Set-OwnedServiceStatus 'StartService' 'Running'
    if ($service.ProcessId -le 0) { throw 'The running service has no SCM process ID.' }
    $hostProcess = Get-CimInstance Win32_Process -OperationTimeoutSec 5 -Filter "ProcessId=$($service.ProcessId)"
    if ($null -eq $hostProcess -or $hostProcess.ExecutablePath -cne $wrapper) {
        throw 'Cannot attribute the SCM process to the staged service host.'
    }
    $timer = [Diagnostics.Stopwatch]::StartNew()
    do {
        $listener = @(Get-CimInstance -ClassName MSFT_NetTCPConnection -Namespace root/StandardCimv2 -OperationTimeoutSec 5 -Filter "State=2 AND LocalPort=$port")
        if ($listener.Count -gt 0) { break }
        Start-Sleep -Milliseconds 200
    } while ($timer.Elapsed.TotalSeconds -lt 15)
    if ($service.State -ne 'Running' -or $listener.Count -ne 1 -or $listener[0].LocalAddress -cne '127.0.0.1') {
        throw 'The running service must have one IPv4 loopback listener.'
    }
    $child = Get-CimInstance Win32_Process -OperationTimeoutSec 5 -Filter "ProcessId=$($listener[0].OwningProcess)"
    if ($null -eq $child -or $child.ParentProcessId -ne $service.ProcessId -or -not [string]::Equals($child.ExecutablePath, $hub, $pathComparison)) {
        throw 'Cannot attribute the loopback listener to the running SCM service child.'
    }
    $handler = [Net.Http.HttpClientHandler]::new()
    $handler.UseProxy = $false
    $handler.AllowAutoRedirect = $false
    $client = [Net.Http.HttpClient]::new($handler)
    try {
        $client.Timeout = [TimeSpan]::FromSeconds(5)
        $response = $client.GetAsync("http://127.0.0.1:$port/api/tasks").GetAwaiter().GetResult()
        try {
            if ([int]$response.StatusCode -ne 200) { throw 'Ordinary Hub health request failed.' }
            $body = [Text.Json.JsonDocument]::Parse($response.Content.ReadAsStringAsync().GetAwaiter().GetResult())
            try {
                $revision = $body.RootElement.GetProperty('revision')
                $tasks = $body.RootElement.GetProperty('tasks')
                $ids = @($tasks.EnumerateArray() | ForEach-Object { $_.GetProperty('id').GetString() } | Sort-Object)
                if ($revision.GetRawText() -cne [string]$fixture.revision -or $ids.Count -ne $fixtureIds.Count -or
                    $ids[0] -cne $fixtureIds[0] -or $ids[1] -cne $fixtureIds[1]) {
                    throw 'Ordinary Hub health response does not match the fixture.'
                }
            } finally { $body.Dispose() }
        } finally { $response.Dispose() }
    } finally { $client.Dispose() }
    $afterProbe = Get-OwnedService
    if ($afterProbe.State -ne 'Running' -or $afterProbe.ProcessId -ne $service.ProcessId) {
        throw 'The owned SCM instance changed during the readiness probe.'
    }
    Assert-Ledger
}

function Stop-RehearsalService {
    $service = Set-OwnedServiceStatus 'StopService' 'Stopped'
    if ($service.State -ne 'Stopped' -or $service.ExitCode -ne 0 -or $service.ServiceSpecificExitCode -ne 0) {
        throw 'The service did not stop cleanly.'
    }
    Assert-FreePorts
}

try {
    Invoke-Stage 'stage' {
        New-OwnedDirectory $scratch ''
        Copy-OwnedFile $FixturePath $backup $fixtureHash
        New-OwnedDirectory $installParent '0x001200a9'
        New-OwnedDirectory $install '0x001200a9'
        New-OwnedDirectory $dataParent '0x001200a9'
        New-OwnedDirectory $data '0x001301bf'
        New-OwnedDirectory $temp '0x001301bf'
        Copy-OwnedExecutable $HubExe $hub $hubHash
        Copy-OwnedExecutable $ServiceExe $wrapper $wrapperHash
        Copy-OwnedExecutable $VerifierExe $verifier $verifierHash
        Copy-OwnedFile $FixturePath $ledger $fixtureHash
        Assert-Ledger
        Write-Host "syntheticFixtureSha256=$fixtureHash"
    }
    Invoke-Stage 'register' {
        $script:serviceCreateAttempted = $true
        $result = Invoke-CimMethod -OperationTimeoutSec 5 -ClassName Win32_Service -MethodName Create -Arguments @{
            Name = $serviceName
            DisplayName = $displayName
            PathName = $imagePath
            ServiceType = [byte]16
            ErrorControl = [byte]1
            StartMode = 'Manual'
            DesktopInteract = $false
            StartName = $account
        }
        if ($result.ReturnValue -ne 0) { throw "SCM create failed ($($result.ReturnValue))." }
    }
    Invoke-Stage 'start-and-health' { Start-AndCheckHub }
    Invoke-Stage 'stop' { Stop-RehearsalService; Assert-Ledger }
    Invoke-Stage 'restart-and-health' { Start-AndCheckHub }
    Write-Host 'VerifyHubService positive: verified-by-running-SCM-and-real-gated-hub-child'
    Invoke-Stage 'final-stop' { Stop-RehearsalService; Assert-Ledger }
} finally {
    Invoke-Stage 'restore' {
        if ($serviceCreateAttempted -and (Get-RehearsalService)) {
            $service = Set-OwnedServiceStatus 'StopService' 'Stopped'
            $result = Invoke-CimMethod -OperationTimeoutSec 5 -InputObject $service -MethodName Delete
            if ($result.ReturnValue -ne 0) { throw "SCM delete failed ($($result.ReturnValue))." }
        }
        $timer = [Diagnostics.Stopwatch]::StartNew()
        while ($remaining = Get-RehearsalService) {
            Assert-OwnedService $remaining
            if ($timer.Elapsed.TotalSeconds -ge 10) {
                throw 'Service name is still occupied. Preserving staged files.'
            }
            Start-Sleep -Milliseconds 200
        }
        # Path and marker contents cannot establish native identity. Leave
        # these directories and their markers for the hosted VM to recycle.
        foreach ($directory in $directories) {
            Write-Warning "Preserving rehearsal directory for VM recycle because native ownership identity is unverified: $directory"
        }
        Assert-FreePorts
        if ((Get-Sha $FixturePath) -cne $fixtureHash) { throw 'The original fixture hash changed.' }
    }
}
