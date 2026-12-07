import { createHash } from 'node:crypto';
import * as filesystem from 'node:fs/promises';
import { isAbsolute, join, resolve } from 'node:path';
import { Readable } from 'node:stream';

const EXECUTABLES = Object.freeze({
  codex: 'codex.exe',
  'google-antigravity': 'agy.exe',
  anthropic: 'claude.exe',
});
const MAX_BYTES = 512 * 1024 * 1024;
const READ_CHUNK_BYTES = 64 * 1024;
const DOWNLOAD_TIMEOUT_MS = 120_000;
const VERSION = /^[0-9]{1,8}(?:\.[0-9]{1,8}){2}$/u;
const HASHES = Object.freeze({ sha256: /^[a-f0-9]{64}$/u, sha512: /^[a-f0-9]{128}$/u });

function fail(code) {
  throw Object.assign(new Error(code), { code });
}

function pinnedArtifact(entry) {
  const { provider, version, platform, arch, format, origin, url, size, algorithm, digest, signer } = entry;
  if (typeof provider !== 'string' || !Object.hasOwn(EXECUTABLES, provider)
    || typeof version !== 'string' || !VERSION.test(version)
    || platform !== 'win32' || arch !== 'x64' || format !== 'raw-exe'
    || !Number.isSafeInteger(size) || size < 1 || size > MAX_BYTES
    || typeof algorithm !== 'string' || !Object.hasOwn(HASHES, algorithm)
    || typeof digest !== 'string' || !HASHES[algorithm].test(digest)
    || (signer !== undefined && (typeof signer !== 'string' || !signer.trim()))) {
    fail('PROVIDER_CATALOG_INVALID');
  }
  const location = typeof url === 'string' ? URL.parse(url) : null;
  if (!location || location.protocol !== 'https:' || location.origin !== origin
    || location.username || location.password || location.href !== url || /[?#]/u.test(url)) {
    fail('PROVIDER_ORIGIN_INVALID');
  }
  return Object.freeze({ provider, version, platform, arch, format, origin, url, size, algorithm, digest, signer });
}

async function* download(artifact, fetchArtifact, callerSignal) {
  if (!fetchArtifact) fail('PROVIDER_ARTIFACT_UNAVAILABLE');
  const deadline = AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS);
  const signal = callerSignal ? AbortSignal.any([callerSignal, deadline]) : deadline;
  signal.throwIfAborted();
  const response = await fetchArtifact(artifact.url, {
    signal, redirect: 'error', credentials: 'omit', headers: { 'accept-encoding': 'identity' },
  });
  const encoding = response.headers.get('content-encoding');
  const length = response.headers.get('content-length');
  if (response.status !== 200 || response.url !== artifact.url || response.redirected
    || (encoding !== null && encoding !== 'identity')
    || (length !== null && length !== String(artifact.size))) {
    await response.body?.cancel();
    fail('PROVIDER_RESPONSE_INVALID');
  }
  if (!response.body) fail('PROVIDER_RESPONSE_INVALID');

  const stream = Readable.fromWeb(response.body, { signal });
  for await (const chunk of stream) {
    yield chunk;
  }
  signal.throwIfAborted();
}

async function missingAsNull(operation) {
  try {
    return await operation();
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}

async function checkDirectory(files, directory, { create = false, optional = false } = {}) {
  if (create) {
    try {
      await files.mkdir(directory);
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
    }
  }
  const metadata = await missingAsNull(() => files.lstat(directory));
  if (!metadata && optional) return false;
  if (!metadata?.isDirectory() || await files.realpath(directory) !== directory) {
    fail('PROVIDER_DIRECTORY_UNSAFE');
  }
  return true;
}

function sameFile(before, after) {
  return after?.isFile() && after.nlink === 1 && before.size === after.size
    && before.dev === after.dev && before.ino === after.ino
    && before.mtimeMs === after.mtimeMs && before.ctimeMs === after.ctimeMs;
}

async function checkInstalled(files, directory, executable, artifact, verifySigner, signal) {
  if (!await checkDirectory(files, directory, { optional: true })) return false;
  const names = await files.readdir(directory);
  const path = join(directory, executable);
  const metadata = await missingAsNull(() => files.lstat(path));
  if (names.length !== 1 || names[0] !== executable || !metadata?.isFile()
    || metadata.nlink !== 1 || metadata.size !== artifact.size || await files.realpath(path) !== path) {
    fail('PROVIDER_INSTALL_CONFLICT');
  }
  const file = await files.open(path, 'r');
  try {
    if (!sameFile(metadata, await file.stat())) {
      fail('PROVIDER_INSTALL_CONFLICT');
    }
    const hash = createHash(artifact.algorithm);
    const bytes = Buffer.alloc(READ_CHUNK_BYTES);
    let offset = 0;
    while (offset <= artifact.size) {
      signal?.throwIfAborted();
      const length = Math.min(bytes.length, artifact.size + 1 - offset);
      const { bytesRead } = await file.read(bytes, 0, length, offset);
      if (!bytesRead) break;
      hash.update(bytes.subarray(0, bytesRead));
      offset += bytesRead;
    }
    if (offset !== artifact.size) fail('PROVIDER_SIZE_MISMATCH');
    if (hash.digest('hex') !== artifact.digest) fail('PROVIDER_DIGEST_MISMATCH');
  } finally {
    await file.close();
  }
  if (artifact.signer !== undefined && await verifySigner?.(path, artifact.signer) !== true) {
    fail('PROVIDER_SIGNER_UNVERIFIED');
  }
  if (!sameFile(metadata, await missingAsNull(() => files.lstat(path))) || await files.realpath(path) !== path) {
    fail('PROVIDER_INSTALL_CONFLICT');
  }
  return true;
}

async function writeArtifact(files, path, source, size, signal) {
  const file = await files.open(path, 'wx');
  try {
    let sizeWritten = 0;
    for await (const chunk of source) {
      if (chunk.length > size - sizeWritten) fail('PROVIDER_SIZE_MISMATCH');
      let offset = 0;
      while (offset < chunk.length) {
        signal?.throwIfAborted();
        const { bytesWritten } = await file.write(chunk, offset, chunk.length - offset, sizeWritten);
        if (!bytesWritten) fail('PROVIDER_WRITE_INCOMPLETE');
        offset += bytesWritten;
        sizeWritten += bytesWritten;
      }
    }
    if (sizeWritten !== size) fail('PROVIDER_SIZE_MISMATCH');
    await file.sync();
  } finally {
    await file.close();
  }
}

async function publish(files, parent, destination, executable, source, artifact, verifySigner, signal) {
  const staging = await files.mkdtemp(join(parent, '.stage-'));
  const stagedFile = join(staging, executable);
  let published = false;
  try {
    await writeArtifact(files, stagedFile, source, artifact.size, signal);
    await checkInstalled(files, staging, executable, artifact, verifySigner, signal);
    signal?.throwIfAborted();
    await files.rename(staging, destination);
    published = true;
  } finally {
    if (!published) {
      await missingAsNull(() => files.unlink(stagedFile));
      await files.rmdir(staging);
    }
  }
}

// Trusted Runner code supplies these dependencies. The catalog must be bundled
// with the Runner. The user directory is a canonical, existing per-user root.
// A network adapter must honor the supplied fetch options and AbortSignal.
// A signer adapter must verify the given local file without modifying it.
// Call install only after owner approval of the exact plan. It publishes a
// versioned path for later activation by the Runner.
export function createProviderBootstrap({
  catalog = [], userDataDirectory, fetchArtifact, verifySigner, files = filesystem,
  platform = process.platform, arch = process.arch,
} = {}) {
  const plans = new Map();
  for (const entry of catalog) {
    const artifact = pinnedArtifact(entry);
    const key = `${artifact.provider}/${artifact.version}`;
    if (plans.has(key)) fail('PROVIDER_CATALOG_INVALID');
    plans.set(key, artifact);
  }

  function plan(provider, version) {
    if (platform !== 'win32' || arch !== 'x64') fail('PROVIDER_TARGET_UNSUPPORTED');
    if (typeof provider !== 'string' || typeof version !== 'string') fail('PROVIDER_ARTIFACT_UNAVAILABLE');
    const artifact = plans.get(`${provider}/${version}`);
    if (!artifact) fail('PROVIDER_ARTIFACT_UNAVAILABLE');
    return artifact;
  }

  async function install(approved, { offlineBytes, signal } = {}) {
    const artifact = plan(approved?.provider, approved?.version);
    if (artifact !== approved) fail('PROVIDER_PLAN_MISMATCH');
    signal?.throwIfAborted();
    if (typeof userDataDirectory !== 'string' || !isAbsolute(userDataDirectory)
      || resolve(userDataDirectory) !== userDataDirectory) fail('PROVIDER_DIRECTORY_UNSAFE');
    await checkDirectory(files, userDataDirectory);
    const root = join(userDataDirectory, 'provider-bootstrap');
    const parent = join(root, artifact.provider);
    await checkDirectory(files, root, { create: true });
    await checkDirectory(files, parent, { create: true });
    const lock = join(parent, '.install-lock');
    try {
      await files.mkdir(lock);
    } catch (error) {
      if (error.code === 'EEXIST') fail('PROVIDER_INSTALL_BUSY');
      throw error;
    }

    try {
      const destination = join(parent, artifact.version);
      const executable = EXECUTABLES[artifact.provider];
      const executablePath = join(destination, executable);
      if (await checkInstalled(files, destination, executable, artifact, verifySigner, signal)) {
        signal?.throwIfAborted();
        return { status: 'reused', executablePath };
      }
      if (artifact.signer !== undefined && !verifySigner) fail('PROVIDER_SIGNER_UNVERIFIED');
      if (offlineBytes !== undefined && (!Buffer.isBuffer(offlineBytes) || offlineBytes.length !== artifact.size)) {
        fail('PROVIDER_SIZE_MISMATCH');
      }
      const source = offlineBytes === undefined ? download(artifact, fetchArtifact, signal) : [offlineBytes];
      signal?.throwIfAborted();
      await publish(files, parent, destination, executable, source, artifact, verifySigner, signal);
      return { status: 'installed', executablePath };
    } finally {
      await files.rmdir(lock);
    }
  }

  return Object.freeze({ plan, install });
}
