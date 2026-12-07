import { spawnSync } from 'node:child_process';
import { lstatSync, realpathSync } from 'node:fs';
import { win32 } from 'node:path';

const profileIdPattern = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,99}$/u;
const sidPattern = /^S-1-(?:0|[1-9][0-9]{0,9})(?:-(?:0|[1-9][0-9]{0,9})){1,15}$/u;
const deviceName = /^(?:con|prn|aux|nul|conin\$|conout\$|(?:com|lpt)[0-9¹²³]) *(?:\.|$)/iu;

function validSid(value) {
  return typeof value === 'string' && value === value.trim() && sidPattern.test(value)
    && value.slice(4).split('-').every(part => Number(part) <= 0xffffffff);
}

function canonicalWindowsPath(value) {
  return typeof value === 'string' && value === value.trim() && /^[A-Z]:\\[^\\]/iu.test(value)
    && !/[\x00-\x1f\x7f/:"<>|?*]/u.test(value.slice(2)) && win32.normalize(value) === value
    && value.slice(3).split('\\').every(part => part && !/[ .]$/u.test(part) && !deviceName.test(part));
}

// CreateProcessW gives the child the calling process's primary token. This
// fixed script does not impersonate or resolve a SID from an account name.
// The directory goes in the child environment as literal data.
const tokenProbe = Buffer.from([
  "$ErrorActionPreference = 'Stop'",
  'try {',
  '  $identity = [Security.Principal.WindowsIdentity]::GetCurrent()',
  '  try { $sid = $identity.User.Value } finally { $identity.Dispose() }',
  '  if ($sid -cne $env:HUB_RUNNER_EXPECTED_SID) { exit 1 }',
  '  $target = $env:HUB_RUNNER_USER_DATA_DIRECTORY',
  '  $root = [IO.Path]::GetPathRoot($target)',
  "  if ([IO.DriveInfo]::new($root).DriveType -ne 'Fixed') { exit 1 }",
  '  $path = $root',
  "  foreach ($component in @('') + $target.Substring($root.Length).Split('\\')) {",
  '    if ($component) { $path = [IO.Path]::Combine($path, $component) }',
  '    $attributes = [IO.File]::GetAttributes($path)',
  '    if (($attributes -band [IO.FileAttributes]::ReparsePoint) -or',
  '        -not ($attributes -band [IO.FileAttributes]::Directory)) { exit 1 }',
  '  }',
  '  [Console]::Out.Write($sid)',
  '  exit 0',
  '} catch { exit 1 }',
].join('\n'), 'utf16le').toString('base64');

// The local launcher must pin the real, OS-managed Windows directory and the
// owner-approved execution tuple. profileId is the Runner's logical profile ID.
// This reader checks the data directory's identity at read time. Code using
// the directory later must still protect its own file operations from races.
export function createWindowsExecutionReader({ windowsDirectory, expectedExecution } = {}, {
  platform = process.platform, arch = process.arch, run = spawnSync,
  stat = lstatSync, realpath = realpathSync.native,
} = {}) {
  const unavailable = () => null;
  if (platform !== 'win32' || arch !== 'x64' || !canonicalWindowsPath(windowsDirectory)) return unavailable;

  const { executionIdentity, profileId, installMode, userDataDirectory } = expectedExecution ?? {};
  if (!validSid(executionIdentity) || typeof profileId !== 'string' || profileId !== profileId.trim()
    || !profileIdPattern.test(profileId) || installMode !== 'user'
    || !canonicalWindowsPath(userDataDirectory)) return unavailable;

  const context = Object.freeze({ executionIdentity, profileId, installMode, userDataDirectory });
  const systemDirectory = win32.join(windowsDirectory, 'System32');
  const executable = win32.join(systemDirectory, 'WindowsPowerShell', 'v1.0', 'powershell.exe');

  function readDirectoryIdentity() {
    try {
      const result = run(executable, ['-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand', tokenProbe], {
        cwd: systemDirectory,
        env: {
          SystemRoot: windowsDirectory,
          HUB_RUNNER_EXPECTED_SID: executionIdentity,
          HUB_RUNNER_USER_DATA_DIRECTORY: userDataDirectory,
        },
        shell: false,
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
        timeout: 5000,
        maxBuffer: 4096,
      });
      if (result.error || result.signal !== null || result.status !== 0
        || !Buffer.isBuffer(result.stderr) || result.stderr.length !== 0
        || !Buffer.isBuffer(result.stdout) || !result.stdout.equals(Buffer.from(executionIdentity))) return null;

      const directory = stat(userDataDirectory, { bigint: true });
      if (!directory.isDirectory() || directory.ino === 0n || realpath(userDataDirectory) !== userDataDirectory) return null;
      return `${directory.dev}:${directory.ino}`;
    } catch {
      return null;
    }
  }

  const initialDirectory = readDirectoryIdentity();
  if (initialDirectory === null) return unavailable;
  return function readLocalExecution() {
    return readDirectoryIdentity() === initialDirectory ? context : null;
  };
}
