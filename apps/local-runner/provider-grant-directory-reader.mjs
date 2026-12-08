import { execFile, spawnSync } from 'node:child_process';
import { realpathSync } from 'node:fs';
import { win32 } from 'node:path';
import { maxOwnerBindingBytes, ownerBindingFilename } from './provider-owner-binding.mjs';
import { windowsFileAllAccess, windowsFileGenericRights, windowsFileSupportedAccess } from './windows-file-access-mask.mjs';

const systemRoot = 'C:\\Windows';
const powershellHome = win32.join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0');
const powershell = win32.join(powershellHome, 'powershell.exe');
const grantFilename = 'provider-setup-grants.json';
const maxProviderGrantBytes = 64 * 1024;
export const providerLaunchFilename = 'provider-launch.json';
export const providerRunnerFilename = 'provider-runner.json';
const timeout = 5_000;
const maxBuffer = 512 * 1024;
const maxEntries = 32;
const maxAces = 256;
const deviceName = /^(?:con|prn|aux|nul|conin\$|conout\$|(?:com|lpt)[0-9¹²³]) *(?:\.|$)/iu;
const sidPattern = /^S-1-(?:0|[1-9][0-9]{0,14})(?:-(?:0|[1-9][0-9]{0,9})){1,15}$/u;

// P/Invoke definitions live in memory. GetKernelObjectSecurity supplies the binary
// descriptor before an ACL wrapper can normalize its entries.
const script = String.raw`
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
$PSModuleAutoloadingPreference = 'None'
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)

function Add-NativeMethod($library, $name, [type]$result, [type[]]$parameters) {
    $method = $builder.DefinePInvokeMethod(
        $name, $library, [Reflection.MethodAttributes]'Public, Static, PinvokeImpl',
        [Reflection.CallingConventions]::Standard, $result, $parameters,
        [Runtime.InteropServices.CallingConvention]::Winapi, [Runtime.InteropServices.CharSet]::Unicode)
    $method.SetImplementationFlags($method.GetMethodImplementationFlags() -bor
        [Reflection.MethodImplAttributes]::PreserveSig)
}

function Read-Descriptor([byte[]]$bytes, [bool]$directory) {
    $raw = [Security.AccessControl.RawSecurityDescriptor]::new($bytes, 0)
    $acl = $raw.DiscretionaryAcl
    $control = [int]$raw.ControlFlags
    $protected = ($control -band 0x1000) -ne 0
    if ($null -eq $raw.Owner -or ($control -band 0x8004) -ne 0x8004 -or
        $null -eq $acl -or $acl.Count -lt 1 -or $acl.Count -gt 256 -or $acl.Revision -notin 2, 4) {
        throw 'Unsupported descriptor'
    }

    $offset = [BitConverter]::ToUInt32($bytes, 16)
    $length = [BitConverter]::ToUInt16($bytes, $offset + 2)
    if ($offset -lt 20 -or $length -ne $acl.BinaryLength -or $offset + $length -gt $bytes.Length) {
        throw 'Invalid DACL extent'
    }
    $roundTrip = [byte[]]::new($length)
    $acl.GetBinaryForm($roundTrip, 0)
    if ([Convert]::ToBase64String($bytes, $offset, $length) -cne [Convert]::ToBase64String($roundTrip)) {
        throw 'DACL projection lost information'
    }

    $previousRank = 0
    $aces = @(
        foreach ($ace in $acl) {
            $flags = [int]$ace.AceFlags
            if ($ace -isnot [Security.AccessControl.CommonAce] -or $ace.IsCallback -or
                $null -eq $ace.SecurityIdentifier -or $ace.OpaqueLength -ne 0 -or
                $ace.BinaryLength -ne 8 + $ace.SecurityIdentifier.BinaryLength -or
                ($flags -band 0x1f) -ne $flags -or
                (($flags -band 0x0c) -ne 0 -and ($flags -band 3) -eq 0) -or
                ($protected -and ($flags -band 0x10) -ne 0) -or
                (-not $directory -and $flags -ne 0 -and -not ($readArtifact -and $flags -eq 0x10))) {
                throw 'Unsupported ACE'
            }
            switch ([int]$ace.AceType) {
                0 { $type = 'allow'; $rank = 1 }
                1 { $type = 'deny'; $rank = 0 }
                default { throw 'Unsupported ACE type' }
            }
            if (($flags -band 0x10) -ne 0) { $rank = 2 }
            if ($rank -lt $previousRank) { throw 'Noncanonical DACL' }
            $previousRank = $rank
            $bits = [long]$ace.AccessMask -band 4294967295L
            if ($bits -eq 0 -or ($bits -band ${windowsFileSupportedAccess}L) -ne $bits) {
                $script:snapshotStage = 25
                throw 'Unsupported access mask'
            }
            $mask = $bits -band ${windowsFileAllAccess}
            foreach ($pair in ${Object.entries(windowsFileGenericRights).map(([generic, mapped]) =>
    `(${generic}L,${mapped})`).join(',')}) {
                if ($bits -band $pair[0]) { $mask = $mask -bor $pair[1] }
            }
            @{ type = $type; sid = $ace.SecurityIdentifier.Value; mask = $mask; flags = $flags }
        }
    )
    @{ ownerSid = $raw.Owner.Value; daclProtected = $protected; daclCanonical = $true; aces = $aces }
}

function Read-DriveMapping($root, $buffer) {
    $length = $native::QueryDosDeviceW($root.Substring(0, 2), $buffer, 32768)
    if ($length -lt 2 -or $native::GetDriveTypeW($root) -ne 3) { throw 'Unsupported drive' }
    $mapping = [Runtime.InteropServices.Marshal]::PtrToStringUni($buffer, $length).Split([char]0)[0]
    if ($mapping -cnotmatch '^\\Device\\HarddiskVolume[0-9]+\z') { throw 'Unsupported drive mapping' }
    $mapping
}

function Read-Payload($handle, $buffer) {
    [uint32]$size = 0
    $limit = if ($readGrants) { ${maxProviderGrantBytes} + 1 } else { ${maxOwnerBindingBytes} + 1 }
    while ($size -lt $limit) {
        [uint32]$count = 0
        if ($native::ReadFile($handle, [IntPtr]::Add($buffer, $size), $limit - $size,
            [ref]$count, [IntPtr]::Zero) -eq 0) { throw 'Read failed' }
        if ($count -eq 0) { break }
        $size += $count
    }
    if ($size -eq 0 -or $size -ge $limit) { throw 'Unexpected binding size' }
    $bytes = [byte[]]::new($size)
    [Runtime.InteropServices.Marshal]::Copy($buffer, $bytes, 0, $size)
    [Convert]::ToBase64String($bytes)
}

function Read-Entry($path, $directory, $mapping, $buffer, $capacity, $bindingHandles, $expectedOwner) {
    $binding = $null -ne $bindingHandles
    # FILE_READ_DATA (FILE_LIST_DIRECTORY on ancestors) participates in
    # share-access checks. A metadata-only handle cannot pin the path chain.
    $access = if ($binding) { 0x20081 } else { 0x20080 }
    $share = if ($binding) { 1 } else { 7 }
    $script:snapshotStage = 14
    $handle = $native::CreateFileW($path, $access, $share, [IntPtr]::Zero, 3, 0x02200000, [IntPtr]::Zero)
    if ($handle.ToInt64() -eq -1 -or $handle -eq [IntPtr]::Zero) { throw 'Open failed' }
    if ($binding) { $bindingHandles.Add($handle) }
    try {
        $script:snapshotStage = 15
        if ($native::GetFileType($handle) -ne 1) { throw 'Unexpected handle type' }
        $length = $native::GetFinalPathNameByHandleW($handle, $buffer, 512, 2)
        if ($length -eq 0 -or $length -ge 512) { throw 'Final path unavailable' }
        $resolved = [Runtime.InteropServices.Marshal]::PtrToStringUni($buffer, $length)
        $ordinal = [StringComparison]::Ordinal
        $script:snapshotStage = 16
        if (-not [string]::Equals($resolved, $mapping + $path.Substring(2), $ordinal) -and
            ($path.Length -ne 3 -or -not [string]::Equals($resolved, $mapping, $ordinal))) {
            throw 'Unexpected final path'
        }
        $script:snapshotStage = 17
        if ($native::GetFileInformationByHandle($handle, $buffer) -eq 0) { throw 'File information unavailable' }
        $attributes = [Runtime.InteropServices.Marshal]::ReadInt32($buffer)
        $links = [Runtime.InteropServices.Marshal]::ReadInt32($buffer, 40)
        if (($attributes -band 0x440) -ne 0 -or ((($attributes -band 0x10) -ne 0) -ne $directory) -or
            (-not $directory -and $links -ne 1)) {
            throw 'Unexpected file attributes or links'
        }
        $script:snapshotStage = 18
        [uint32]$volumeFlags = 0
        if ($native::GetVolumeInformationByHandleW($handle, [IntPtr]::Zero, 0, [IntPtr]::Zero,
            [IntPtr]::Zero, [ref]$volumeFlags, [IntPtr]::Zero, 0) -eq 0 -or ($volumeFlags -band 8) -eq 0) {
            throw 'Persistent ACL support unavailable'
        }

        $script:snapshotStage = 19
        [uint32]$used = 0
        if ($native::GetKernelObjectSecurity($handle, 5, $buffer, $capacity, [ref]$used) -eq 0 -or
            $used -lt 20 -or $used -gt $capacity) { throw 'Descriptor unavailable' }
        $bytes = [byte[]]::new($used)
        [Runtime.InteropServices.Marshal]::Copy($buffer, $bytes, 0, $used)
        $script:snapshotStage = 20
        $entry = Read-Descriptor $bytes $directory
        $entry.path = $path
        $entry.kind = if ($directory) { 'directory' } else { 'file' }
        $entry.reparsePoint = $false
        $script:snapshotStage = 21
        if ($expectedOwner -and ($entry.ownerSid -cne $expectedOwner -or -not $entry.daclProtected)) {
            throw 'Unexpected binding owner or DACL'
        }
        if ($binding -and -not $directory) {
            $script:snapshotStage = 22
            $entry.payload = Read-Payload $handle $buffer
        }
        $entry
    } finally {
        if (-not $binding) { $null = $native::CloseHandle($handle) }
    }
}

try {
    $script:snapshotStage = 10
    $assembly = [AppDomain]::CurrentDomain.DefineDynamicAssembly(
        [Reflection.AssemblyName]::new('HubGrantDirectoryReader'), [Reflection.Emit.AssemblyBuilderAccess]::Run)
    $builder = $assembly.DefineDynamicModule('Native').DefineType('NativeMethods', 'Public')
    Add-NativeMethod 'kernel32.dll' 'CreateFileW' ([IntPtr]) @([string], [uint32], [uint32], [IntPtr], [uint32], [uint32], [IntPtr])
    Add-NativeMethod 'kernel32.dll' 'GetFileType' ([uint32]) @([IntPtr])
    Add-NativeMethod 'kernel32.dll' 'GetFileInformationByHandle' ([int]) @([IntPtr], [IntPtr])
    Add-NativeMethod 'kernel32.dll' 'GetFinalPathNameByHandleW' ([uint32]) @([IntPtr], [IntPtr], [uint32], [uint32])
    Add-NativeMethod 'kernel32.dll' 'GetVolumeInformationByHandleW' ([int]) @([IntPtr], [IntPtr], [uint32],
        [IntPtr], [IntPtr], [uint32].MakeByRefType(), [IntPtr], [uint32])
    Add-NativeMethod 'advapi32.dll' 'GetKernelObjectSecurity' ([int]) @([IntPtr], [uint32], [IntPtr], [uint32], [uint32].MakeByRefType())
    Add-NativeMethod 'kernel32.dll' 'CloseHandle' ([int]) @([IntPtr])
    Add-NativeMethod 'kernel32.dll' 'ReadFile' ([int]) @([IntPtr], [IntPtr], [uint32], [uint32].MakeByRefType(), [IntPtr])
    Add-NativeMethod 'kernel32.dll' 'GetDriveTypeW' ([uint32]) @([string])
    Add-NativeMethod 'kernel32.dll' 'QueryDosDeviceW' ([uint32]) @([string], [IntPtr], [uint32])
    $native = $builder.CreateType()

    $script:snapshotStage = 11
    $inputBytes = [Convert]::FromBase64String([Console]::ReadLine())
    $paths = [Text.UTF8Encoding]::new($false, $true).GetString($inputBytes).Split([char]10)
    $handles = $null
    if ($readBinding) {
        $ownerSid = $paths[0]
        $paths = $paths[1..($paths.Count - 1)]
        $script:snapshotStage = 12
        $identity = [Security.Principal.WindowsIdentity]::GetCurrent()
        try {
            if ($identity.User.Value -cne $ownerSid) { throw 'Unexpected process token SID' }
        } finally {
            $identity.Dispose()
        }
        $handles = [Collections.Generic.List[IntPtr]]::new()
    }
    $script:snapshotStage = 11
    if ($paths.Count -lt 3 -or $paths.Count -gt 32) { throw 'Unexpected path count' }
    $capacity = 131072
    $buffer = [Runtime.InteropServices.Marshal]::AllocHGlobal($capacity)
    try {
        $script:snapshotStage = 13
        $mapping = Read-DriveMapping $paths[0] $buffer
        $entries = @(
            for ($index = 0; $index -lt $paths.Count; $index++) {
                $expectedOwner = if ($readBinding -and $index -ge $paths.Count - 2) { $ownerSid }
                Read-Entry $paths[$index] ($index -lt $paths.Count - 1) $mapping $buffer $capacity $handles $expectedOwner
            }
        )
        $script:snapshotStage = 23
        if (-not [string]::Equals((Read-DriveMapping $paths[0] $buffer), $mapping, [StringComparison]::Ordinal)) {
            throw 'Drive mapping changed'
        }
    } finally {
        if ($readBinding) {
            for ($index = $handles.Count - 1; $index -ge 0; $index--) {
                $null = $native::CloseHandle($handles[$index])
            }
        }
        [Runtime.InteropServices.Marshal]::FreeHGlobal($buffer)
    }
    $script:snapshotStage = 24
    $snapshot = @{ fixedLocalVolume = $true; entries = $entries }
    Import-Module ([IO.Path]::Combine($PSHOME, 'Modules\Microsoft.PowerShell.Utility\Microsoft.PowerShell.Utility.psd1'))
    [Console]::WriteLine(($snapshot | Microsoft.PowerShell.Utility\ConvertTo-Json -Compress -Depth 6))
} catch {
    if ($fixtureSnapshotStages) { exit $script:snapshotStage }
    exit 1
}
`;

const args = Object.freeze([
  '-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand',
  Buffer.from(script, 'utf16le').toString('base64'),
]);
const bindingArgs = Object.freeze([
  ...args.slice(0, -1),
  Buffer.from('$readBinding = $true\n' + script, 'utf16le').toString('base64'),
]);
const grantPayloadArgs = Object.freeze([
  ...args.slice(0, -1),
  Buffer.from('$readBinding = $true\n$readGrants = $true\n' + script, 'utf16le').toString('base64'),
]);
const artifactArgs = Object.freeze([
  ...args.slice(0, -1),
  Buffer.from('$readArtifact = $true\n' + script, 'utf16le').toString('base64'),
]);
const executionProfileArgs = Object.freeze([
  ...args.slice(0, -1),
  Buffer.from(String.raw`
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
try {
    $identity = [Security.Principal.WindowsIdentity]::GetCurrent()
    try {
        [Console]::WriteLine($identity.User.Value)
        foreach ($folder in 'UserProfile', 'ApplicationData', 'LocalApplicationData') {
            [Console]::WriteLine([Environment]::GetFolderPath($folder, 'DoNotVerify'))
        }
    } finally { $identity.Dispose() }
} catch { exit 1 }
`, 'utf16le').toString('base64'),
]);
const profileArgs = Object.freeze([
  ...args.slice(0, -1),
  Buffer.from(String.raw`
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
try {
    $identity = [Security.Principal.WindowsIdentity]::GetCurrent()
    try {
        [Console]::WriteLine($identity.User.Value)
        [Console]::WriteLine([Environment]::GetFolderPath('LocalApplicationData', 'DoNotVerify'))
    } finally { $identity.Dispose() }
} catch { exit 1 }
`, 'utf16le').toString('base64'),
]);

function approvedPaths(directory, filename) {
  if (typeof directory !== 'string' || !directory.isWellFormed() || !/^[A-Za-z]:\\[^\\]/u.test(directory) ||
      directory.length >= 248 || win32.normalize(directory) !== directory ||
      /[\x00-\x1f\x7f/:"<>|?*]/u.test(directory.slice(2)) ||
      directory.slice(3).split('\\').some(part => !part || /[ .]$/u.test(part) || deviceName.test(part)) ||
      !filename || !filename.isWellFormed() || /[\\\x00-\x1f\x7f/:"<>|?*]|[ .]$/u.test(filename) ||
      deviceName.test(filename)) return null;

  const file = win32.join(directory, filename);
  if (file.length >= 260) return null;
  const paths = [file];
  for (let path = directory; ; path = win32.dirname(path)) {
    paths.push(path);
    if (path === win32.dirname(path)) break;
  }
  return paths.length <= maxEntries ? paths.reverse() : null;
}

function powershellOptions() {
  return {
    cwd: powershellHome,
    env: {
      SystemRoot: systemRoot,
      WINDIR: systemRoot,
      PATH: win32.join(systemRoot, 'System32'),
      PSModulePath: win32.join(powershellHome, 'Modules'),
    },
    encoding: 'buffer',
    timeout,
    killSignal: 'SIGKILL',
    maxBuffer,
    windowsHide: true,
  };
}

export function verifiedWindowsDirectory() {
  try {
    if (process.platform === 'win32' &&
        realpathSync.native(String.raw`\\?\GLOBALROOT\SystemRoot\System32\WindowsPowerShell\v1.0\powershell.exe`) === powershell) {
      return systemRoot;
    }
  } catch {
    // An unsupported Windows installation cannot establish this boundary.
  }
}

function runPowerShell(executable, arguments_, input) {
  return new Promise((resolve, reject) => {
    const child = execFile(executable, arguments_, powershellOptions(), (error, stdout, stderr) => {
      if (error || stderr.length !== 0) reject(new Error('Windows ACL observation failed'));
      else resolve(stdout);
    });
    child.stdin.on('error', reject);
    child.stdin.end(input);
  });
}

function exactFields(value, fields) {
  return value !== null && typeof value === 'object' && !Array.isArray(value) &&
    Object.keys(value).length === fields.length && fields.every(field => Object.hasOwn(value, field));
}

function validSid(value) {
  if (typeof value !== 'string' || value.trim() !== value || !sidPattern.test(value)) return false;
  const [authority, ...parts] = value.slice(4).split('-');
  return Number(authority) <= 0xffffffffffff && parts.every(part => Number(part) <= 0xffffffff);
}

function validAce(ace, isFile, protectedDacl, artifact) {
  return exactFields(ace, ['type', 'sid', 'mask', 'flags']) &&
    (ace.type === 'allow' || ace.type === 'deny') && validSid(ace.sid) &&
    Number.isInteger(ace.mask) && ace.mask > 0 && ace.mask <= windowsFileAllAccess && (ace.mask & ~windowsFileAllAccess) === 0 &&
    Number.isInteger(ace.flags) && ace.flags >= 0 && ace.flags <= 0x1f &&
    ((ace.flags & 0x0c) === 0 || (ace.flags & 3) !== 0) &&
    (!protectedDacl || (ace.flags & 0x10) === 0) &&
    (!isFile || ace.flags === 0 || (artifact && ace.flags === 0x10));
}

function validEntry(entry, path, isFile, artifact) {
  if (!exactFields(entry, ['path', 'kind', 'reparsePoint', 'ownerSid', 'daclProtected', 'daclCanonical', 'aces']) ||
      entry.path !== path || entry.kind !== (isFile ? 'file' : 'directory') || entry.reparsePoint !== false ||
      !validSid(entry.ownerSid) || typeof entry.daclProtected !== 'boolean' || entry.daclCanonical !== true ||
      !Array.isArray(entry.aces) || entry.aces.length < 1 || entry.aces.length > maxAces) return false;

  let previousRank = 0;
  for (const ace of entry.aces) {
    if (!validAce(ace, isFile, entry.daclProtected, artifact)) return false;
    const rank = (ace.flags & 0x10) !== 0 ? 2 : ace.type === 'allow' ? 1 : 0;
    if (rank < previousRank) return false;
    previousRank = rank;
  }
  return true;
}

// The caller must pin and independently approve the directory. This observes
// metadata for its ancestors and the policy's one fixed grant filename.
// Canonicality covers explicit deny/allow order and placement of inherited
// ACEs, whose relative order is preserved; inheritance origin is unavailable.
// Attributes and DACL come from one handle per entry. Handles are opened by
// absolute path and closed before return. The walk is neither handle-relative
// nor atomic and cannot bind later file access to an observed object, protect
// against swaps across entries, or guarantee that a DACL or link count persists.
export async function readProviderGrantDirectorySnapshot(protectedDirectory, { run = runPowerShell } = {}) {
  const paths = approvedPaths(protectedDirectory, grantFilename);
  return readSnapshot(paths, args, run);
}

// Payload readers use fixed filenames and keep the checked path chain open
// until they finish reading. The caller must verify the returned ACL snapshot.
export async function readProviderOwnerBindingSnapshot(applicationRoot, expectedOwnerSid, { run = runPowerShell } = {}) {
  if (!validSid(expectedOwnerSid)) return null;
  const paths = approvedPaths(applicationRoot, ownerBindingFilename);
  return readSnapshot(paths, bindingArgs, run, expectedOwnerSid);
}

export async function readProtectedProviderLaunchSnapshot(protectedDirectory, expectedOwnerSid, { run = runPowerShell } = {}) {
  if (!validSid(expectedOwnerSid)) return null;
  return readSnapshot(approvedPaths(protectedDirectory, providerLaunchFilename), bindingArgs, run, expectedOwnerSid);
}

export async function readProtectedRunnerReferences(protectedDirectory, expectedOwnerSid, { run = runPowerShell } = {}) {
  if (!validSid(expectedOwnerSid)) return null;
  return readSnapshot(approvedPaths(protectedDirectory, providerRunnerFilename), bindingArgs, run, expectedOwnerSid);
}

// Restricted to caller-selected local files. Payloads (including PEM bytes)
// come from the handle whose metadata was checked and stay in-process.
export async function readProviderArtifact(path, expectedOwnerSid, { run = runPowerShell } = {}, { payload = false } = {}) {
  if (!validSid(expectedOwnerSid) || typeof path !== 'string') return null;
  const paths = approvedPaths(win32.dirname(path), win32.basename(path));
  if (paths?.at(-1) !== path) return null;
  return payload ? readSnapshot(paths, grantPayloadArgs, run, expectedOwnerSid, maxProviderGrantBytes)
    : readSnapshot(paths, artifactArgs, run);
}

export function readCurrentProtectedProviderGrants(protectedDirectory, expectedOwnerSid, { run = spawnSync } = {}) {
  if (!validSid(expectedOwnerSid) || (run === spawnSync && !verifiedWindowsDirectory())) return null;
  const paths = approvedPaths(protectedDirectory, grantFilename);
  if (!paths) return null;
  try {
    const child = run(powershell, grantPayloadArgs, { ...powershellOptions(), shell: false,
      input: snapshotInput(paths, expectedOwnerSid) });
    if (child.error || child.status !== 0 || child.signal !== null ||
        !Buffer.isBuffer(child.stderr) || child.stderr.length !== 0) return null;
    return decodeSnapshot(child.stdout, paths, expectedOwnerSid, maxProviderGrantBytes);
  } catch {
    return null;
  }
}

export async function readProtectedProviderGrantSnapshot(protectedDirectory, expectedOwnerSid, { run = runPowerShell } = {}) {
  if (!validSid(expectedOwnerSid)) return null;
  return readSnapshot(approvedPaths(protectedDirectory, grantFilename), grantPayloadArgs, run, expectedOwnerSid, maxProviderGrantBytes);
}

const fixtureSnapshotStages = new Map([
  [10, 'native-initialization'], [11, 'input'], [12, 'token-check'], [13, 'drive-mapping'],
  [14, 'handle-open'], [15, 'handle-type-or-final-path-query'], [16, 'final-path-match'],
  [17, 'file-information'], [18, 'volume-acl-support'], [19, 'descriptor-query'],
  [20, 'descriptor-projection'], [21, 'binding-owner-or-protection'], [22, 'payload-read'],
  [23, 'drive-recheck-or-cleanup'], [24, 'snapshot-serialization'], [25, 'descriptor-access-mask'],
]);

// Hosted smoke failure probe. The stock reader keeps its normal exit and
// result contract. Only fixed stage names are returned on a probe failure.
export async function probeProviderOwnerBindingFixture(applicationRoot, expectedOwnerSid, { run = spawnSync } = {}) {
  const paths = approvedPaths(applicationRoot, ownerBindingFilename);
  if (!paths || !validSid(expectedOwnerSid)) return { stage: 'input' };
  let stage = 'process-unavailable';
  if (run === spawnSync && process.platform !== 'win32') return { stage };

  const command = Buffer.from(bindingArgs.at(-1), 'base64').toString('utf16le');
  const encoded = Buffer.from('$fixtureSnapshotStages = $true\n' + command, 'utf16le').toString('base64');
  const result = await readSnapshot(paths, [...bindingArgs.slice(0, -1), encoded], (executable, args, input) => {
    const child = run(executable, args, { ...powershellOptions(), input: Buffer.from(input, 'ascii') });
    if (child.error || child.signal !== null || !Buffer.isBuffer(child.stderr) || child.stderr.length !== 0) {
      return null;
    }
    if (child.status !== 0) {
      stage = fixtureSnapshotStages.get(child.status) ?? 'process-unavailable';
      return null;
    }
    stage = 'snapshot-validation';
    return child.stdout;
  }, expectedOwnerSid);
  return result ? { result } : { stage };
}

// Read only the inherited token SID and OS-resolved per-user install base.
// No process environment profile, working directory or binding file is an input.
export async function readWindowsInstallProfile({ run = runPowerShell } = {}) {
  if (run === runPowerShell && process.platform !== 'win32') return null;
  try {
    // The existing collector uses C:\\Windows. Confirm that path denotes the
    // OS system directory before using it from an ordinary application launch.
    if (run === runPowerShell && !verifiedWindowsDirectory()) return null;
    const output = await run(powershell, profileArgs, '');
    if (!Buffer.isBuffer(output) || output.length > 2048) return null;
    const [ownerSid, localAppData, end, ...extra] =
      new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(output).split(/\r?\n/u);
    if (end !== '' || extra.length || !validSid(ownerSid) || !approvedPaths(localAppData, ownerBindingFilename)) {
      return null;
    }
    return { ownerSid, localAppData };
  } catch {
    return null;
  }
}

export async function readWindowsProviderExecutionProfile({ run = runPowerShell } = {}) {
  const windowsDirectory = run === runPowerShell ? verifiedWindowsDirectory() : systemRoot;
  if (!windowsDirectory) return null;
  try {
    const output = await run(powershell, executionProfileArgs, '');
    if (!Buffer.isBuffer(output) || output.length > 4096) return null;
    const [ownerSid, userProfile, appData, localAppData, end, ...extra] =
      new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(output).split(/\r?\n/u);
    if (end !== '' || extra.length || !validSid(ownerSid) ||
        ![userProfile, appData, localAppData].every(path => approvedPaths(path, ownerBindingFilename))) return null;
    return { ownerSid, userProfile, appData, localAppData, windowsDirectory };
  } catch {
    return null;
  }
}

function snapshotInput(paths, expectedOwnerSid) {
  const lines = expectedOwnerSid === undefined ? paths : [expectedOwnerSid, ...paths];
  return Buffer.from(lines.join('\n'), 'utf8').toString('base64') + '\n';
}

async function readSnapshot(paths, command, run, expectedOwnerSid, maxPayloadBytes = maxOwnerBindingBytes) {
  if (!paths || (run === runPowerShell && process.platform !== 'win32')) return null;

  try {
    return decodeSnapshot(await run(powershell, command, snapshotInput(paths, expectedOwnerSid)),
      paths, expectedOwnerSid, maxPayloadBytes, command === artifactArgs);
  } catch {
    return null;
  }
}

function decodeSnapshot(output, paths, expectedOwnerSid, maxPayloadBytes, artifact = false) {
  if (!Buffer.isBuffer(output) || output.length > maxBuffer) return null;
  const snapshot = JSON.parse(new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(output));
  if (!exactFields(snapshot, ['fixedLocalVolume', 'entries']) || snapshot.fixedLocalVolume !== true ||
      !Array.isArray(snapshot.entries) || snapshot.entries.length !== paths.length) return null;

  let bytes;
  if (expectedOwnerSid !== undefined) {
    const leaf = snapshot.entries.at(-1);
    if (!leaf || typeof leaf.payload !== 'string' || leaf.payload.length > Math.ceil(maxPayloadBytes / 3) * 4) {
      return null;
    }
    bytes = Buffer.from(leaf.payload, 'base64');
    if (bytes.length === 0 || bytes.length > maxPayloadBytes || bytes.toString('base64') !== leaf.payload) return null;
    delete leaf.payload;
  }
  if (!snapshot.entries.every((entry, index) => validEntry(entry, paths[index], index === paths.length - 1, artifact))) return null;
  return bytes ? { snapshot, bytes } : snapshot;
}
