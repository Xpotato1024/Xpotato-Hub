import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import * as fs from 'node:fs/promises';
import { extname, parse } from 'node:path';
import { localPath, version } from './workspace-paths.mjs';

const DEADLINE_MS = 10_000;
const MAX_OUTPUT_BYTES = 64 * 1024;
const WINDOWS = process.platform === 'win32';
const PROFILE_ENV = WINDOWS
  ? ['SystemRoot', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA']
  : ['HOME', 'XDG_CONFIG_HOME', 'XDG_RUNTIME_DIR', 'DBUS_SESSION_BUS_ADDRESS'];
const AUTH_REQUIRED = /^(?:Error: )?Authentication required[.!]?$/iu;
// Exact stderr diagnostic verified with the official agy v1.5.25 binary.
const SIGN_IN_FOR_USAGE = 'Error: Please sign in to view account usage. Launch the CLI without arguments to sign in.';
const ERROR_STATUS = /(?:^|[^a-z])(?:errors?|failed|failure|denied|rejected|unavailable|unauthenticated|unauthorized|cancell?ed|aborted|invalid|required|timeout)(?:$|[^a-z])/iu;
const RESET_TIME = /^(\d{4}-\d{2}-\d{2})T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/u;

function probeEnvironment(env) {
  const childEnv = { LANG: 'C', LC_ALL: 'C', NO_COLOR: '1' };
  for (const key of PROFILE_ENV) {
    // Windows looks up environment variables case insensitively.
    const name = WINDOWS ? Object.keys(env).find((name) => name.toUpperCase() === key.toUpperCase()) : key;
    const value = name === undefined ? undefined : env[name];
    if (typeof value === 'string' && value) childEnv[key] = value;
  }
  return childEnv;
}

async function matchesExecutable(executable, expectedSha512, files, signal) {
  const before = await files.lstat(executable, { bigint: true });
  if (!before.isFile() || before.size < 1n || before.size > BigInt(Number.MAX_SAFE_INTEGER)
    || (!WINDOWS && (before.mode & 0o111n) === 0n)) return false;
  if (localPath(await files.realpath(executable)) !== executable) return false;
  signal.throwIfAborted();

  const flags = constants.O_RDONLY | (WINDOWS ? 0 : constants.O_NOFOLLOW | constants.O_NONBLOCK);
  const file = await files.open(executable, flags);
  try {
    signal.throwIfAborted();
    const opened = await file.stat({ bigint: true });
    if (!opened.isFile() || version(opened) !== version(before)) return false;
    const hash = createHash('sha512');
    const stream = file.createReadStream({ end: Number(opened.size) - 1, autoClose: false, signal });
    for await (const chunk of stream) hash.update(chunk);
    if (hash.digest('hex') !== expectedSha512) return false;
    return localPath(await files.realpath(executable)) === executable
      && version(await files.lstat(executable, { bigint: true })) === version(opened);
  } finally {
    await file.close();
  }
}

function isRecord(value) {
  return value !== null && typeof value === 'object' && Object.getPrototypeOf(value) === Object.prototype;
}

function nonBlankString(value) {
  return typeof value === 'string' && value.trim().length > 0;
}

function hasErrorMarker(record) {
  return Object.hasOwn(record, 'error') || Object.hasOwn(record, 'errors')
    || (Object.hasOwn(record, 'is_error') && record.is_error !== false)
    || record.success === false || record.ok === false
    || (typeof record.status === 'string' && ERROR_STATUS.test(record.status));
}

function validBucket(bucket) {
  if (!isRecord(bucket) || hasErrorMarker(bucket)
    || !nonBlankString(bucket.id) || !nonBlankString(bucket.name) || !nonBlankString(bucket.window)
    || !Number.isFinite(bucket.remaining_fraction) || bucket.remaining_fraction < 0 || bucket.remaining_fraction > 1
    || typeof bucket.reset_time !== 'string') return false;

  const date = RESET_TIME.exec(bucket.reset_time)?.[1];
  if (!date || !Number.isFinite(Date.parse(bucket.reset_time))) return false;
  // Date.parse may normalize an impossible calendar date instead of rejecting it.
  const midnight = new Date(`${date}T00:00:00Z`);
  return Number.isFinite(midnight.getTime()) && midnight.toISOString().startsWith(date);
}

function confirmsAccount(stdout) {
  let response;
  try {
    response = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(stdout)));
  } catch {
    return false;
  }

  // Google excludes Gemini API-key mode for usage. Require the observed quota
  // structure and zero model activity without assuming a success status literal.
  if (!isRecord(response) || !nonBlankString(response.status) || hasErrorMarker(response)
    || response.num_turns !== 0 || !isRecord(response.usage) || hasErrorMarker(response.usage)
    || response.usage.total_tokens !== 0) return false;

  const { command } = response;
  if (!isRecord(command) || command.name !== 'usage' || hasErrorMarker(command)
    || !isRecord(command.data) || hasErrorMarker(command.data)) return false;

  const { groups } = command.data;
  return Array.isArray(groups) && groups.every((group) =>
    isRecord(group) && !hasErrorMarker(group) && nonBlankString(group.name) && typeof group.description === 'string'
    && Array.isArray(group.buckets) && group.buckets.every(validBucket)
  ) && groups.some((group) => group.buckets.length > 0);
}

function usageState(code, signal, stdout, stderr) {
  if (signal) return 'unavailable';
  if (code === 0) {
    return stderr.length === 0 && confirmsAccount(stdout) ? 'account-verified' : 'account-response-unverified';
  }
  if (code !== 1) return 'unavailable';
  const rawError = Buffer.concat(stderr).toString('utf8');
  if (stdout.length === 0 && rawError.replace(/\r?\n$/u, '') === SIGN_IN_FOR_USAGE) {
    return 'auth-required';
  }
  const out = Buffer.concat(stdout).toString('utf8').trim();
  const err = rawError.trim();
  if ((!out && AUTH_REQUIRED.test(err)) || (!err && AUTH_REQUIRED.test(out))) {
    return 'auth-required';
  }
  return 'unavailable';
}

function runUsage(executable, spawnImpl, env, signal) {
  return new Promise((resolve) => {
    const child = spawnImpl(executable, ['usage', '--json'], {
      cwd: parse(executable).root,
      env: probeEnvironment(env),
      shell: false,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    const stdout = [];
    const stderr = [];
    let bytes = 0;
    let finished = false;

    function finish(state) {
      finished = true;
      stdout.length = stderr.length = 0;
      signal.removeEventListener('abort', stop);
      resolve(state);
    }

    function stop() {
      if (finished) return;
      finish('unavailable');
      try {
        child.kill('SIGKILL');
      } catch {
        // Keep the failure sanitized even if the process has already exited.
      }
      child.stdout.destroy();
      child.stderr.destroy();
    }

    function capture(chunks, chunk) {
      if (finished) return;
      bytes += chunk.length;
      if (bytes > MAX_OUTPUT_BYTES) stop();
      else chunks.push(chunk);
    }

    child.stdout.on('data', (chunk) => capture(stdout, chunk));
    child.stderr.on('data', (chunk) => capture(stderr, chunk));
    child.stdout.on('error', stop);
    child.stderr.on('error', stop);
    child.on('error', stop);
    child.once('close', (code, exitSignal) => {
      if (!finished) finish(usageState(code, exitSignal, stdout, stderr));
    });
    signal.addEventListener('abort', stop, { once: true });
    if (signal.aborted) stop();
  });
}

// Use an owner-controlled installation path and a SHA-512 from the official
// release manifest (agy >= 1.5.22). Keep both inputs in trusted runner config.
// The CLI can use its existing account session; the adapter reads only the binary.
export async function checkProvider({ executablePath, expectedSha512 } = {}, {
  files = fs, spawnImpl = spawn, env = process.env,
} = {}) {
  if (executablePath == null || executablePath === '' || expectedSha512 == null || expectedSha512 === '') {
    return { state: 'setup-required' };
  }

  let executable;
  try {
    executable = localPath(executablePath);
  } catch {
    return { state: 'invalid-executable' };
  }
  if ((WINDOWS && extname(executable).toLowerCase() !== '.exe')
    || typeof expectedSha512 !== 'string' || !/^[a-f\d]{128}$/iu.test(expectedSha512)) {
    return { state: 'invalid-executable' };
  }

  const controller = new AbortController();
  let timer;
  try {
    const deadline = new Promise((resolve) => {
      timer = setTimeout(() => {
        controller.abort();
        resolve('unavailable');
      }, DEADLINE_MS);
    });
    const probe = async () => {
      if (!await matchesExecutable(executable, expectedSha512.toLowerCase(), files, controller.signal)) {
        return 'invalid-executable';
      }
      controller.signal.throwIfAborted();
      return runUsage(executable, spawnImpl, env, controller.signal);
    };
    return { state: await Promise.race([probe(), deadline]) };
  } catch (error) {
    return { state: error?.code === 'ENOENT' ? 'invalid-executable' : 'unavailable' };
  } finally {
    clearTimeout(timer);
  }
}
