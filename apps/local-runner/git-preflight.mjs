import { execFile } from 'node:child_process';
import { lstatSync, realpathSync } from 'node:fs';
import { isAbsolute, join, normalize } from 'node:path';
import { fields, validId } from './protocol.mjs';
import { encodeGitResult, gitInput } from './git-contract.mjs';

const MAX_OUTPUT = 1024 * 1024;
const TIMEOUT_MS = 5000;
const WINDOWS = process.platform === 'win32';
const DISABLED_CONFIG = /^(?:include(?:if)?\.|filter\.|extensions\.(?!objectformat$)|core\.(?:worktree|sparsecheckout(?:cone)?)$)/iu;
const INDEX_ENTRY = /^[HM] (?:100644|100755|120000) [0-9a-f]+ [0-3]\t/u;
const GIT_OPTIONS = ['--no-pager', '--no-optional-locks', '--no-replace-objects', '--no-lazy-fetch',
  '-c', 'core.fsmonitor=false', '-c', 'core.untrackedCache=false', '-c', 'core.ignoreStat=false',
  '-c', 'core.attributesFile=/dev/null', '-c', 'core.excludesFile=/dev/null'];

const fault = (code) => Object.assign(new Error('Git preflight failed'), { preflightCode: code });
const errorResult = (code) => ({ status: 'error', code });

function localPath(path) {
  if (typeof path !== 'string' || !isAbsolute(path) || /[\r\n\0]/u.test(path)
    || (WINDOWS && !/^[a-z]:[\\/]/iu.test(path))) throw new Error('Expected an absolute local Git path');
  return normalize(path);
}

function identify(path, type) {
  const canonical = localPath(realpathSync.native(path));
  if (path !== canonical) throw fault('checkout-identity');
  const stat = lstatSync(canonical, { bigint: true });
  if (!stat[type]() || stat.ino === 0n) throw fault('checkout-identity');
  return { id: String(stat.dev) + ':' + String(stat.ino), stat };
}

function checkoutIdentity(checkout) {
  const gitDir = join(checkout, '.git');
  const root = identify(checkout, 'isDirectory').id;
  const metadata = identify(gitDir, 'isDirectory').id;
  const config = identify(join(gitDir, 'config'), 'isFile');
  for (const name of ['commondir', 'gitdir', 'config.worktree']) {
    if (lstatSync(join(gitDir, name), { throwIfNoEntry: false })) throw fault('unsupported-checkout');
  }
  return { root, metadata, config: [config.id, config.stat.size, config.stat.mtimeNs, config.stat.ctimeNs].join(':') };
}

function readGit(executable, checkout, args, deadline, signal) {
  if (signal?.aborted) throw fault('aborted');
  const remaining = Math.ceil(deadline - performance.now());
  if (remaining <= 0) throw fault('timeout');
  const env = {
    ...Object.fromEntries(Object.entries(process.env).filter(([key]) => /^(?:systemroot|windir)$/iu.test(key))),
    GIT_DIR: join(checkout, '.git'), GIT_WORK_TREE: checkout,
    GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_ATTR_NOSYSTEM: '1',
    GIT_OPTIONAL_LOCKS: '0', GIT_TERMINAL_PROMPT: '0', GIT_ALLOW_PROTOCOL: '', LC_ALL: 'C',
  };
  return new Promise((resolve, reject) => {
    execFile(executable, [...GIT_OPTIONS, ...args], {
      cwd: checkout, env, timeout: remaining, maxBuffer: MAX_OUTPUT, signal, shell: false, windowsHide: true,
    }, (error, stdout) => {
      if (!error) resolve(stdout);
      else if (error.name === 'AbortError') reject(fault('aborted'));
      else if (error.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') reject(fault('output-limit'));
      else if (error.killed) reject(fault('timeout'));
      else reject(fault(typeof error.code === 'number' ? 'git-exit' : 'git-launch'));
    });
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
  fields(config, ['executable', 'checkouts']);
  const executable = localPath(realpathSync.native(localPath(config.executable)));
  if (WINDOWS && !executable.toLowerCase().endsWith('.exe')) throw new Error('Use a fixed native Git executable');
  const executableId = identify(executable, 'isFile').id;
  if (!config.checkouts || typeof config.checkouts !== 'object' || Array.isArray(config.checkouts)) {
    throw new Error('Expected a local Git checkout map');
  }
  const approved = new Map(Object.entries(config.checkouts).map(([repoId, path]) => {
    if (!validId(repoId)) throw new Error('Invalid local Git repository ID');
    const checkout = localPath(path);
    try {
      return [repoId, { checkout, ...checkoutIdentity(checkout) }];
    } catch (error) {
      return [repoId, { error: error.preflightCode ?? 'checkout-identity' }];
    }
  }));

  return async ({ scope, expectedSha }, signal) => {
    const { repoId } = gitInput(scope?.repoId, expectedSha);
    const grant = approved.get(repoId);
    if (!grant) return errorResult('local-grant-missing');
    if (grant.error) return errorResult(grant.error);
    const { checkout, root, metadata } = grant;
    const gitDir = join(checkout, '.git');
    const deadline = performance.now() + timeoutMs;
    const git = (args) => readGit(executable, checkout, args, deadline, signal);
    try {
      const before = checkoutIdentity(checkout);
      if (before.root !== root || before.metadata !== metadata || identify(executable, 'isFile').id !== executableId) {
        throw fault('checkout-identity');
      }
      validateConfig(await git(['config', '--file', join(gitDir, 'config'), '--no-includes', '--null', '--list']));
      const verifyIdentity = () => {
        const after = checkoutIdentity(checkout);
        if (after.root !== root || after.metadata !== metadata || after.config !== before.config) throw fault('checkout-changed');
      };
      verifyIdentity();
      const identity = (await git(['rev-parse', '--show-toplevel', '--absolute-git-dir'])).replace(/\r?\n$/u, '').split(/\r?\n/u);
      if (identity.length !== 2 || localPath(identity[0]) !== checkout || localPath(identity[1]) !== gitDir) {
        throw fault('checkout-identity');
      }
      const head = () => git(['rev-parse', '--verify', 'HEAD^{commit}']);
      const headBefore = await head();
      const index = await git(['ls-files', '-v', '--stage', '-z']);
      if (index.split('\0').some((entry) => entry && !INDEX_ENTRY.test(entry))) throw fault('unsupported-checkout');
      verifyIdentity();
      const porcelain = await git(['status', '--porcelain=v1', '-z', '--untracked-files=all', '--ignore-submodules=all', '--no-renames']);
      if (headBefore !== await head()) throw fault('checkout-changed');
      verifyIdentity();
      const headSha = headBefore.replace(/\r?\n$/u, '');
      const dirty = porcelain.length > 0;
      if (dirty && !porcelain.endsWith('\0')) throw fault('invalid-output');
      const status = headSha !== expectedSha ? 'mismatch' : dirty ? 'dirty' : 'matched';
      return JSON.parse(encodeGitResult({ status, headSha, dirty }, expectedSha));
    } catch (error) {
      return errorResult(error.preflightCode ?? (error.status ? 'invalid-output' : 'checkout-identity'));
    }
  };
}
