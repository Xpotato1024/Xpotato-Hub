import { spawn } from 'node:child_process';
import { extname, parse } from 'node:path';
import { localPath } from './workspace-paths.mjs';

const DEADLINE_MS = 10_000;
const CLEANUP_DEADLINE_MS = 2_000;
const MAX_OUTPUT_BYTES = 64 * 1024;
const WINDOWS = process.platform === 'win32';
const PROFILE_ENV = WINDOWS
  ? ['SystemRoot', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA']
  : ['HOME', 'XDG_CONFIG_HOME', 'XDG_RUNTIME_DIR', 'DBUS_SESSION_BUS_ADDRESS'];
const PROFILE_HOME = WINDOWS ? 'USERPROFILE' : 'HOME';
const CLAUDE_SUBSCRIPTIONS = new Set(['pro', 'max', 'team', 'enterprise']);
const CLAUDE_OTHER_AUTH = new Set(['oauth_token', 'api_key', 'api_key_helper', 'third_party']);
const AGY_SIGN_IN = 'Error: Please sign in to view account usage. Launch the CLI without arguments to sign in.';
const AGY_AUTH_REQUIRED = /^(?:Error: )?Authentication required[.!]?$/iu;
const ERROR_STATUS = /(?:^|[^a-z])(?:errors?|failed|failure|denied|rejected|unavailable|unauthenticated|unauthorized|cancell?ed|aborted|invalid|required|timeout)(?:$|[^a-z])/iu;
const RESET_TIME = /^(\d{4}-\d{2}-\d{2})T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/u;

function probeEnvironment(provider, env, codexHome) {
  const childEnv = { LANG: 'C', LC_ALL: 'C', NO_COLOR: '1' };
  for (const key of PROFILE_ENV) {
    const name = WINDOWS ? Object.keys(env).find((name) => name.toUpperCase() === key.toUpperCase()) : key;
    const value = name === undefined ? undefined : env[name];
    if (typeof value === 'string' && value) childEnv[key] = value;
  }
  if (provider === 'codex') {
    childEnv.CODEX_HOME = localPath(codexHome);
    if (parse(childEnv.CODEX_HOME).root === childEnv.CODEX_HOME) throw new Error('Invalid Codex home');
  } else {
    localPath(childEnv[PROFILE_HOME]);
  }
  return childEnv;
}

function codexState(code, stdout, stderr) {
  // The native CLI writes these status lines to stderr. ChatGPT is an auth-mode marker.
  if (stdout) return 'unknown';
  const status = stderr.replace(/\r?\n$/u, '');
  if (code === 0 && status === 'Logged in using ChatGPT') return 'account-verified';
  if (code === 1 && status === 'Not logged in') return 'auth-required';
  if (code === 0 && (status.startsWith('API key configured - ')
    || status === 'Logged in using Amazon Bedrock API key'
    || status === 'Logged in using Amazon Bedrock AWS access keys')) return 'auth-rejected';
  return 'unknown';
}

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function cleanRecord(value) {
  return isRecord(value) && !Object.hasOwn(value, 'error') && !Object.hasOwn(value, 'errors')
    && (!Object.hasOwn(value, 'is_error') || value.is_error === false)
    && value.success !== false && value.ok !== false
    && !(typeof value.status === 'string' && ERROR_STATUS.test(value.status));
}

function parseIsoTime(value) {
  if (typeof value !== 'string') return NaN;
  const date = RESET_TIME.exec(value)?.[1];
  const timestamp = Date.parse(value);
  if (!date || !Number.isFinite(timestamp)) return NaN;
  const midnight = new Date(`${date}T00:00:00Z`);
  return Number.isFinite(midnight.getTime()) && midnight.toISOString().startsWith(date) ? timestamp : NaN;
}

function claudeState(code, stdout, stderr) {
  if (stderr || (code !== 0 && code !== 1)) return 'unknown';
  const reply = JSON.parse(stdout);
  if (!cleanRecord(reply)) return 'unknown';
  const { loggedIn, authMethod, apiProvider, apiKeySource, subscriptionType, loginExpiresAt } = reply;
  if (code === 1 && loggedIn === false && authMethod === 'none'
    && apiKeySource == null && subscriptionType == null) return 'auth-required';
  if (code !== 0 || loggedIn !== true) return 'unknown';
  if (CLAUDE_OTHER_AUTH.has(authMethod)) return 'auth-rejected';
  if (authMethod === 'claude.ai' && apiProvider === 'firstParty' && apiKeySource == null
    && CLAUDE_SUBSCRIPTIONS.has(subscriptionType)) {
    // The CLI reports an expected end time, not an explicit signed-out state.
    if (loginExpiresAt != null && !(parseIsoTime(loginExpiresAt) > Date.now())) return 'unknown';
    return 'account-verified';
  }
  return 'unknown';
}

function nonBlankString(value) {
  return typeof value === 'string' && value.trim().length > 0;
}

function validBucket(bucket) {
  if (!cleanRecord(bucket)
    || !nonBlankString(bucket.id) || !nonBlankString(bucket.name) || !nonBlankString(bucket.window)
    || !Number.isFinite(bucket.remaining_fraction) || bucket.remaining_fraction < 0 || bucket.remaining_fraction > 1) return false;
  return Number.isFinite(parseIsoTime(bucket.reset_time));
}

function antigravityState(code, stdout, stderr) {
  if (code === 1) {
    if (!stdout && stderr.replace(/\r?\n$/u, '') === AGY_SIGN_IN) return 'auth-required';
    const out = stdout.trim();
    const err = stderr.trim();
    return ((!out && AGY_AUTH_REQUIRED.test(err)) || (!err && AGY_AUTH_REQUIRED.test(out)))
      ? 'auth-required' : 'unknown';
  }
  if (code !== 0 || stderr) return 'unknown';

  // Match the existing Antigravity adapter's quota envelope and zero model activity.
  // Google excludes Gemini API-key mode from this command.
  const reply = JSON.parse(stdout);
  if (!cleanRecord(reply) || !nonBlankString(reply.status) || reply.num_turns !== 0
    || !cleanRecord(reply.usage) || reply.usage.total_tokens !== 0) return 'unknown';
  const { command } = reply;
  if (!cleanRecord(command) || command.name !== 'usage' || !cleanRecord(command.data)) return 'unknown';
  const { groups } = command.data;
  const validGroups = Array.isArray(groups) && groups.every((group) =>
    cleanRecord(group) && nonBlankString(group.name) && typeof group.description === 'string'
    && Array.isArray(group.buckets) && group.buckets.every(validBucket));
  return validGroups && groups.some((group) => group.buckets.length > 0) ? 'account-verified' : 'unknown';
}

const PROBES = new Map([
  ['codex', { args: ['login', 'status'], state: codexState }],
  ['google-antigravity', { args: ['usage', '--json'], state: antigravityState }],
  ['anthropic', { args: ['auth', 'status'], state: claudeState }],
]);

export class NativeProbeCleanupError extends Error {
  constructor() {
    super('Native status probe closure could not be confirmed');
  }
}

function runProbe(probe, executable, env, signal, spawnImpl) {
  return new Promise((resolve, reject) => {
    const child = spawnImpl(executable, [...probe.args], {
      cwd: parse(executable).root,
      env,
      shell: false,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    const stdout = [];
    const stderr = [];
    let bytes = 0;
    let finished = false;
    let stopping = false;
    let timer;

    function finish(state, error) {
      finished = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', stop);
      stdout.length = stderr.length = 0;
      if (error) reject(error);
      else resolve(state);
    }

    function stop() {
      if (finished || stopping) return;
      stopping = true;
      clearTimeout(timer);
      stdout.length = stderr.length = 0;
      timer = setTimeout(() => finish('unknown', new NativeProbeCleanupError()), CLEANUP_DEADLINE_MS);
      child.stdout.destroy();
      child.stderr.destroy();
      try {
        child.kill('SIGKILL');
      } catch {
        // A failed kill can race with close. The cleanup deadline bounds that wait.
      }
    }

    function capture(chunks, chunk) {
      if (finished || stopping) return;
      bytes += chunk.length;
      if (bytes > MAX_OUTPUT_BYTES) stop();
      else chunks.push(chunk);
    }

    child.stdout.on('data', (chunk) => capture(stdout, chunk));
    child.stderr.on('data', (chunk) => capture(stderr, chunk));
    child.stdout.on('error', stop);
    child.stderr.on('error', stop);
    child.on('error', () => {
      if (finished) return;
      if (child.pid !== undefined) {
        stop();
        return;
      }
      // Node leaves pid undefined when spawn fails, so there is no process to reap.
      finish('unknown');
      child.stdout.destroy();
      child.stderr.destroy();
    });
    child.once('close', (code, exitSignal) => {
      if (finished) return;
      let state = 'unknown';
      if (!stopping && !exitSignal && !signal?.aborted) {
        try {
          const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
          state = probe.state(code, decoder.decode(Buffer.concat(stdout)), decoder.decode(Buffer.concat(stderr)));
        } catch {
          // Invalid encodings and JSON carry no account evidence.
        }
      }
      finish(state);
    });
    timer = setTimeout(stop, DEADLINE_MS);
    signal?.addEventListener('abort', stop, { once: true });
    if (signal?.aborted) stop();
  });
}

// Runner wiring must authorize the current identity/profile and verify the executable
// for this provider before calling. codexHome comes from that Runner's trusted config.
// The probe inherits the Runner's OS identity. It reads no credential files itself.
export async function probeNativeAccount({ provider, executablePath, signal } = {}, {
  codexHome, env = process.env, spawnImpl = spawn,
} = {}) {
  const probe = PROBES.get(provider);
  if (!probe || signal?.aborted) return 'unknown';
  try {
    const executable = localPath(executablePath);
    if (executable !== executablePath || parse(executable).root === executable
      || (WINDOWS && extname(executable).toLowerCase() !== '.exe')) return 'unknown';
    const childEnv = probeEnvironment(provider, env, codexHome);
    return await runProbe(probe, executable, childEnv, signal, spawnImpl);
  } catch (error) {
    if (error instanceof NativeProbeCleanupError) throw error;
    return 'unknown';
  }
}
