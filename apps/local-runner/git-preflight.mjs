import { execFile } from 'node:child_process';
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, realpathSync } from 'node:fs';
import { dirname, isAbsolute, join, normalize } from 'node:path';
import { fields, validId } from './protocol.mjs';
import { encodeGitResult, gitInput } from './git-contract.mjs';

const MAX_OUTPUT = 1024 * 1024;
const MAX_POINTER = 4096;
const TIMEOUT_MS = 5000;
const WINDOWS = process.platform === 'win32';
const DISABLED_CONFIG = /^(?:include(?:if)?\.|filter\.|extensions\.(?!objectformat$)|core\.(?:worktree|sparsecheckout(?:cone)?)$)/iu;
const INDEX_ENTRY = /^[HM] (?:100644|100755|120000) [0-9a-f]+ [0-3]\t/u;
const GIT_OPTIONS = ['--no-pager', '--no-optional-locks', '--no-replace-objects', '--no-lazy-fetch',
  '-c', 'core.fsmonitor=false', '-c', 'core.untrackedCache=false', '-c', 'core.ignoreStat=false',
  '-c', 'core.attributesFile=/dev/null', '-c', 'core.excludesFile=/dev/null', '-c', 'core.hooksPath=/dev/null'];

const fault = (code) => Object.assign(new Error('Git preflight failed'), { preflightCode: code });
const errorResult = (code) => ({ status: 'error', code });

function localPath(path) {
  if (typeof path !== 'string' || !isAbsolute(path) || /[\r\n\0]/u.test(path)
    || (WINDOWS && !/^[a-z]:[\\/]/iu.test(path))) throw new Error('Expected an absolute local Git path');
  return normalize(path);
}

function identify(path, type) {
  const stat = lstatSync(path, { bigint: true });
  if (!stat[type]() || stat.ino === 0n || path !== localPath(realpathSync.native(path))) throw fault('checkout-identity');
  return { id: String(stat.dev) + ':' + String(stat.ino), stat };
}

const fileVersion = (stat) => [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join(':');

function readPointer(path) {
  const { stat } = identify(path, 'isFile');
  if (stat.size < 1n || stat.size > MAX_POINTER) throw fault('unsupported-checkout');
  const version = fileVersion(stat);
  const fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  try {
    if (fileVersion(fstatSync(fd, { bigint: true })) !== version) throw fault('checkout-changed');
    const buffer = Buffer.alloc(MAX_POINTER + 1);
    const length = readSync(fd, buffer, 0, buffer.length, 0);
    if (BigInt(length) !== stat.size || fileVersion(fstatSync(fd, { bigint: true })) !== version) {
      throw fault('checkout-changed');
    }
    const value = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })
      .decode(buffer.subarray(0, length)).replace(/\r?\n$/u, '');
    if (!value || /[\x00-\x1f\x7f]/u.test(value)) throw fault('checkout-identity');
    return { value, version };
  } finally {
    closeSync(fd);
  }
}

function pointerPath(value) {
  const path = localPath(value);
  if (path !== (WINDOWS ? value.replaceAll('/', '\\') : value)) throw fault('checkout-identity');
  return path;
}

function rejectMetadata(dir, names) {
  for (const name of names) {
    if (lstatSync(join(dir, name), { throwIfNoEntry: false })) throw fault('unsupported-checkout');
  }
}

function checkoutIdentity({ checkout, commonGitDir }) {
  const dotGit = join(checkout, '.git');
  const root = identify(checkout, 'isDirectory').id;
  if (commonGitDir === undefined) {
    const metadata = identify(dotGit, 'isDirectory').id;
    rejectMetadata(dotGit, ['commondir', 'gitdir', 'config.worktree']);
    const configPath = join(dotGit, 'config');
    return { gitDir: dotGit, configPath, layout: JSON.stringify([root, metadata]),
      configVersion: fileVersion(identify(configPath, 'isFile').stat) };
  }

  const common = identify(commonGitDir, 'isDirectory').id;
  const worktrees = join(commonGitDir, 'worktrees');
  const pointer = readPointer(dotGit);
  if (!pointer.value.startsWith('gitdir: ')) throw fault('checkout-identity');
  const gitDir = pointerPath(pointer.value.slice('gitdir: '.length));
  if (dirname(gitDir) !== worktrees) throw fault('checkout-identity');
  const container = identify(worktrees, 'isDirectory').id;
  const admin = identify(gitDir, 'isDirectory').id;
  const commonLink = readPointer(join(gitDir, 'commondir'));
  if (commonLink.value !== '../..' && pointerPath(commonLink.value) !== commonGitDir) throw fault('checkout-identity');
  const backlink = readPointer(join(gitDir, 'gitdir'));
  if (pointerPath(backlink.value) !== dotGit) throw fault('checkout-identity');
  rejectMetadata(gitDir, ['config', 'config.worktree']);
  rejectMetadata(commonGitDir, ['commondir', 'gitdir', 'config.worktree']);
  const objects = identify(join(commonGitDir, 'objects'), 'isDirectory').id;
  const info = identify(join(commonGitDir, 'objects', 'info'), 'isDirectory').id;
  const pack = identify(join(commonGitDir, 'objects', 'pack'), 'isDirectory').id;
  rejectMetadata(join(commonGitDir, 'objects', 'info'), ['alternates', 'http-alternates']);
  const configPath = join(commonGitDir, 'config');
  return { gitDir, configPath, layout: JSON.stringify([root, common, container, admin, gitDir, objects, info, pack,
    pointer, commonLink, backlink]), configVersion: fileVersion(identify(configPath, 'isFile').stat) };
}

function readGit(executable, { checkout, gitDir, commonGitDir }, args, deadline, signal,
  { observeChild, encoding = 'utf8' } = {}) {
  if (signal?.aborted) throw fault('aborted');
  const remaining = Math.ceil(deadline - performance.now());
  if (remaining <= 0) throw fault('timeout');
  const env = {
    ...Object.fromEntries(Object.entries(process.env).filter(([key]) => /^(?:systemroot|windir)$/iu.test(key))),
    GIT_DIR: gitDir, GIT_WORK_TREE: checkout,
    ...(commonGitDir === undefined ? {} : { GIT_COMMON_DIR: commonGitDir }),
    GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_ATTR_NOSYSTEM: '1',
    GIT_OPTIONAL_LOCKS: '0', GIT_TERMINAL_PROMPT: '0', GIT_ALLOW_PROTOCOL: '', LC_ALL: 'C',
  };
  return new Promise((resolve, reject) => {
    const child = execFile(executable, [...GIT_OPTIONS, ...args], {
      cwd: checkout, env, encoding, timeout: remaining, maxBuffer: MAX_OUTPUT, signal, shell: false, windowsHide: true,
    }, (error, stdout) => {
      if (!error) resolve(stdout);
      else if (error.name === 'AbortError') reject(fault('aborted'));
      else if (error.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') reject(fault('output-limit'));
      else if (error.killed) reject(fault('timeout'));
      else reject(fault(typeof error.code === 'number' ? 'git-exit' : 'git-launch'));
    });
    try { observeChild?.(child); } catch { /* Observe only. */ }
  });
}

function validateConfig(output) {
  for (const entry of output.split('\0').filter(Boolean)) {
    const key = entry.split('\n', 1)[0].toLowerCase();
    if (DISABLED_CONFIG.test(key) || (key === 'core.bare' && entry !== 'core.bare\nfalse')) {
      throw fault('unsupported-checkout');
    }
  }
}

export function createGitPreflight(config, { timeoutMs = TIMEOUT_MS } = {}) {
  return createGitInspector(config, timeoutMs);
}

// The file is chosen in local operator configuration, never in a request.
export function createCorrectionInspection(config, file) {
  if (typeof file !== 'string' || !/^[a-z0-9][a-z0-9_-]{0,59}\.txt$/u.test(file)) {
    throw new Error('Expected an approved top-level text filename');
  }
  return createGitInspector(config, TIMEOUT_MS, file);
}

function createGitInspector(config, timeoutMs, correction) {
  fields(config, ['executable', 'checkouts']);
  const executable = localPath(realpathSync.native(localPath(config.executable)));
  if (WINDOWS && !executable.toLowerCase().endsWith('.exe')) throw new Error('Use a fixed native Git executable');
  const executableId = identify(executable, 'isFile').id;
  if (!config.checkouts || typeof config.checkouts !== 'object' || Array.isArray(config.checkouts)) {
    throw new Error('Expected a local Git checkout map');
  }
  const approved = new Map(Object.entries(config.checkouts).map(([repoId, entry]) => {
    if (!validId(repoId)) throw new Error('Invalid local Git repository ID');
    let grant;
    if (typeof entry === 'string') {
      grant = { checkout: localPath(entry) };
    } else {
      fields(entry, ['worktree', 'commonGitDir']);
      grant = { checkout: pointerPath(entry.worktree), commonGitDir: pointerPath(entry.commonGitDir) };
    }
    try {
      return [repoId, { ...grant, ...checkoutIdentity(grant) }];
    } catch (error) {
      return [repoId, { error: error.preflightCode ?? 'checkout-identity' }];
    }
  }));

  return async ({ scope, expectedSha }, signal, observeChild) => {
    const { repoId } = gitInput(scope?.repoId, expectedSha);
    const grant = approved.get(repoId);
    if (!grant) return errorResult('local-grant-missing');
    if (grant.error) return errorResult(grant.error);
    const { checkout, gitDir, commonGitDir, layout } = grant;
    const deadline = performance.now() + timeoutMs;
    try {
      const before = checkoutIdentity(grant);
      if (before.layout !== layout || identify(executable, 'isFile').id !== executableId) {
        throw fault('checkout-identity');
      }
      if (correction) {
        const metadata = commonGitDir ?? gitDir;
        const info = join(metadata, 'objects', 'info');
        for (const dir of [join(metadata, 'objects'), info, join(metadata, 'objects', 'pack')]) {
          identify(dir, 'isDirectory');
        }
        rejectMetadata(info, ['alternates', 'http-alternates']);
        rejectMetadata(metadata, ['info/attributes']);
      }
      // A path below the regular config file cannot be a repository. This keeps
      // Git's config builtin from setting up the checkout before checking the file.
      const configProbe = { checkout, gitDir: join(before.configPath, '.git') };
      validateConfig(await readGit(executable, configProbe,
        ['config', '--file', before.configPath, '--no-includes', '--null', '--list'], deadline, signal, { observeChild }));
      const verifyIdentity = () => {
        const after = checkoutIdentity(grant);
        if (after.layout !== layout || after.configVersion !== before.configVersion
          || identify(executable, 'isFile').id !== executableId) throw fault('checkout-changed');
      };
      const git = (args, options) => {
        verifyIdentity();
        return readGit(executable, grant, args, deadline, signal, options);
      };
      const identity = (await git(['rev-parse', '--path-format=absolute', '--show-toplevel', '--absolute-git-dir', '--git-common-dir']))
        .replace(/\r?\n$/u, '').split(/\r?\n/u);
      if (identity.length !== 3 || localPath(identity[0]) !== checkout || localPath(identity[1]) !== gitDir
        || localPath(identity[2]) !== (commonGitDir ?? gitDir)) {
        throw fault('checkout-identity');
      }
      const head = () => git(['rev-parse', '--verify', 'HEAD^{commit}']);
      const headBefore = await head();
      const index = await git(['ls-files', '-v', '--stage', '-z']);
      if (index.split('\0').some((entry) => entry && !INDEX_ENTRY.test(entry))) throw fault('unsupported-checkout');
      const porcelain = await git(['status', '--porcelain=v1', '-z', '--untracked-files=all',
        '--ignore-submodules=all', '--no-renames', ...(correction ? ['--ignored=matching'] : [])]);
      let patch = null;
      if (correction && (porcelain === '' || porcelain === ` M ${correction}\0`)) {
        const tracked = index.split('\0').filter(Boolean);
        if (!tracked.some(entry => entry.startsWith('H 100644 ') &&
            entry.slice(entry.indexOf('\t') + 1) === correction) ||
            tracked.some(entry => /(?:\t|\/)\.gitattributes$/iu.test(entry))) {
          throw fault('unsupported-checkout');
        }
        if (porcelain) {
          patch = await git(['diff', '--no-ext-diff', '--no-textconv', '--no-color', '--no-renames',
            '--binary', '--src-prefix=a/', '--dst-prefix=b/', 'HEAD', '--', correction], { encoding: 'buffer' });
          const header = Buffer.from(`diff --git a/${correction} b/${correction}\n`);
          if (!patch.subarray(0, header.length).equals(header)) {
            throw fault('invalid-output');
          }
        }
      }
      if (headBefore !== await head()) throw fault('checkout-changed');
      verifyIdentity();
      const headSha = headBefore.replace(/\r?\n$/u, '');
      const dirty = porcelain.length > 0;
      if (dirty && !porcelain.endsWith('\0')) throw fault('invalid-output');
      const status = headSha !== expectedSha ? 'mismatch' : dirty ? 'dirty' : 'matched';
      const result = JSON.parse(encodeGitResult({ status, headSha, dirty }, expectedSha));
      return correction ? { ...result, patch, identity: [checkout, layout, before.configVersion] } : result;
    } catch (error) {
      return errorResult(error.preflightCode ?? (error.status ? 'invalid-output' : 'checkout-identity'));
    }
  };
}
