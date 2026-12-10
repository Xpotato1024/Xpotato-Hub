import { execFileSync } from 'node:child_process';
import { lstatSync, realpathSync } from 'node:fs';
import os from 'node:os';
import { dirname, isAbsolute, join, normalize, parse, relative, sep } from 'node:path';

const WINDOWS = process.platform === 'win32';
const DEVICE = /^(?:con|prn|aux|nul|conin\$|conout\$|(?:com|lpt)[1-9¹²³])(?:\.|$)/iu;
const unsafePath = () => new Error('Unsafe or changed Runner path');

export function localPath(value) {
  if (typeof value !== 'string' || !isAbsolute(value) || /[\x00-\x1f\x7f]/u.test(value)) throw unsafePath();
  const path = WINDOWS ? value.replaceAll('/', '\\') : value;
  if (normalize(path) !== path || (WINDOWS && (!/^[a-z]:\\/iu.test(path)
    || /[:<>"|?*]|[ .](?:\\|$)/u.test(path.slice(2))
    || path.slice(3).split('\\').some((component) => DEVICE.test(component))))) throw unsafePath();
  return path;
}

// Node reports symlinks and junctions but does not expose all Windows reparse
// attributes. Probe with a fixed local command, passing the path only as data.
const windowsProbe = Buffer.from([
  "$ErrorActionPreference = 'Stop'",
  'try {',
  '  $target = $env:HUB_RUNNER_INVENTORY_PATH',
  '  $root = [IO.Path]::GetPathRoot($target)',
  "  if ([IO.DriveInfo]::new($root).DriveType -ne 'Fixed') { exit 1 }",
  '  $path = $root',
  "  foreach ($component in @('') + $target.Substring($root.Length).Split('\\')) {",
  "    if ($component) { $path = [IO.Path]::Combine($path, $component) }",
  '    try { $attrs = [IO.File]::GetAttributes($path) }',
  '    catch [IO.FileNotFoundException], [IO.DirectoryNotFoundException] { break }',
  '    if ($attrs -band [IO.FileAttributes]::ReparsePoint) { exit 1 }',
  '  }',
  '  exit 0',
  '} catch { exit 1 }',
].join('\n'), 'utf16le').toString('base64');

function checkWindowsAttributes(path) {
  if (!WINDOWS) return;
  try {
    const systemRoot = localPath(process.env.SystemRoot);
    execFileSync(join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
      ['-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand', windowsProbe], {
        env: { SystemRoot: systemRoot, HUB_RUNNER_INVENTORY_PATH: path },
        stdio: 'ignore', windowsHide: true, timeout: 5000,
      });
  } catch {
    throw unsafePath();
  }
}

export function inspect(path, type, { optional = false } = {}) {
  checkWindowsAttributes(path);
  const ancestors = [];
  for (let parent = dirname(path); parent !== path; parent = dirname(parent)) {
    ancestors.unshift(parent);
    if (dirname(parent) === parent) break;
  }
  for (const parent of ancestors) {
    if (!lstatSync(parent, { bigint: true }).isDirectory()) throw unsafePath();
  }
  const stat = lstatSync(path, { bigint: true, throwIfNoEntry: !optional });
  if (!stat) return null;
  if (!stat[type]() || stat.ino === 0n || (type === 'isFile' && stat.nlink !== 1n)
    || localPath(realpathSync.native(path)) !== path) throw unsafePath();
  return stat;
}

export function authenticatedHome() {
  const path = localPath(normalize(os.userInfo().homedir));
  if (parse(path).root === path) throw unsafePath();
  const home = path.endsWith(sep) ? path.slice(0, -1) : path;
  inspect(home, 'isDirectory');
  return home;
}

export const identity = (stat) => stat && [stat.dev, stat.ino].join(':');
export const version = (stat) => stat && [identity(stat), stat.size, stat.mtimeNs, stat.ctimeNs].join(':');
export const inside = (root, path) => {
  const child = relative(root, path);
  return child !== '..' && !child.startsWith('..' + sep) && !isAbsolute(child);
};
const overlap = (a, b) => inside(a, b) || inside(b, a);

export function workspaceDirectories(config, configPath) {
  const names = ['workspaceRoot', 'stateDir'];
  if (Object.hasOwn(config, 'codexHome')) names.push('codexHome');
  const paths = Object.fromEntries(names.map((name) => [name, localPath(config[name])]));
  const { workspaceRoot, stateDir, codexHome } = paths;
  const defaultHome = codexHome === undefined ? authenticatedHome() : undefined;
  const effectiveCodexHome = codexHome ?? join(defaultHome, '.codex');
  if (defaultHome !== undefined && (
    workspaceRoot !== join(defaultHome, 'xpotato', 'workspaces')
    || stateDir !== join(defaultHome, 'xpotato', 'runner'))) throw unsafePath();
  if (Object.values(paths).some((path) => parse(path).root === path)
    || overlap(workspaceRoot, stateDir) || inside(workspaceRoot, configPath)
    || (codexHome !== undefined && (overlap(workspaceRoot, codexHome)
      || overlap(stateDir, codexHome) || inside(codexHome, configPath)))) throw unsafePath();

  function protectDefaultPaths() {
    if (defaultHome === undefined) return;
    if (inside(effectiveCodexHome, configPath)) throw unsafePath();
    inspect(configPath, 'isFile');
    inspect(effectiveCodexHome, 'isDirectory', { optional: true });
  }
  protectDefaultPaths();
  const identities = Object.fromEntries(Object.entries(paths)
    .map(([name, path]) => [name, identity(inspect(path, 'isDirectory'))]));

  function verifyDirectory(name) {
    const stat = inspect(paths[name], 'isDirectory');
    if (identity(stat) !== identities[name]) throw unsafePath();
    return stat;
  }
  return {
    paths,
    defaultHome,
    effectiveCodexHome,
    verify(name) {
      if (name === 'workspaceRoot' && defaultHome !== undefined) {
        if (authenticatedHome() !== defaultHome) throw unsafePath();
        verifyDirectory('stateDir');
        protectDefaultPaths();
      }
      return verifyDirectory(name);
    },
  };
}

function rejectConflict(path, conflict) {
  const configured = localPath(path);
  if (conflict(configured)) throw unsafePath();
  // Existing aliases must not hide a conflict. The file consumer handles
  // unavailable files or Git grants.
  let canonical;
  try {
    canonical = localPath(realpathSync.native(configured));
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  if (canonical && conflict(canonical)) throw unsafePath();
}

export function protectWorkspaceFiles(config, { workspaceRoot, codexHome }, effectiveCodexHome = codexHome) {
  for (const file of [config.caFile, config.certFile, config.keyFile, config.executable]) {
    rejectConflict(file, (path) => inside(workspaceRoot, path)
      || (effectiveCodexHome !== undefined && file === config.keyFile && inside(effectiveCodexHome, path)));
  }
}

export function protectGitGrants(config, workspaceRoot) {
  for (const grant of Object.values(config.gitPreflight?.checkouts ?? {})) {
    const paths = typeof grant === 'string' ? [grant] : [grant.worktree, grant.commonGitDir];
    for (const path of paths) rejectConflict(path, (candidate) => overlap(workspaceRoot, candidate));
  }
}

export function rejectGitAncestors(path) {
  for (let parent = path; ; parent = dirname(parent)) {
    if (lstatSync(join(parent, '.git'), { throwIfNoEntry: false })) throw unsafePath();
    if (dirname(parent) === parent) return;
  }
}
