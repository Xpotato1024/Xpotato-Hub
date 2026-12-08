import { createHash, randomUUID } from 'node:crypto';
import { open, readdir } from 'node:fs/promises';
import { dirname, join, parse } from 'node:path';
import { createProviderObservationStore, PROVIDER_OBSERVATION_MAX_AGE_MS } from '../local-runner/provider-observations.mjs';
import { PROVIDER_RELEASE_CATALOG } from '../local-runner/provider-release-catalog.mjs';
import { createProviderSetupRuntime } from '../local-runner/provider-setup-runtime.mjs';
import { identity as fileIdentity, inside, inspect, localPath, version as fileVersion } from '../local-runner/workspace-paths.mjs';

const releases = new Map(PROVIDER_RELEASE_CATALOG.map(release => [release.provider, release]));
const filenames = { codex: 'codex.exe', 'google-antigravity': 'agy.exe', anthropic: 'claude.exe' };
const publicFields = ['runnerId', 'endpointId', 'profileId'];
const contextFields = ['executionIdentity', 'profileId', 'installMode', 'userDataDirectory'];
const identityFields = ['runnerId', 'endpointId', 'certificateFingerprint', ...contextFields];
const safeId = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,99}$/;
const unavailable = () => new Error('Local Runner provider setup context unavailable');
const accountStates = new Map([
  ['account-verified', 'account-verified'], ['official-account-flow', 'auth-required'],
  ['account-denied', 'auth-rejected'], ['account-unknown', 'unknown'],
]);

async function managedCli(path, release, inspectPath, files, verifySigner) {
  const directory = dirname(path);
  if (!inspectPath(directory, 'isDirectory', { optional: true })) return false;
  const before = inspectPath(path, 'isFile');
  const names = await files.readdir(directory);
  if (before.size !== BigInt(release.size) || names.length !== 1 || names[0] !== filenames[release.provider]) {
    throw unavailable();
  }
  const file = await files.open(path, 'r');
  try {
    const stamp = fileVersion(before);
    if (stamp !== fileVersion(await file.stat({ bigint: true }))) throw unavailable();
    const hash = createHash(release.algorithm);
    const bytes = Buffer.alloc(64 * 1024);
    let offset = 0;
    while (offset < release.size) {
      const { bytesRead } = await file.read(bytes, 0, Math.min(bytes.length, release.size - offset), offset);
      if (!bytesRead) throw unavailable();
      hash.update(bytes.subarray(0, bytesRead));
      offset += bytesRead;
    }
    if (hash.digest('hex') !== release.digest || stamp !== fileVersion(await file.stat({ bigint: true })) ||
        (release.signer !== undefined && await verifySigner?.(path, release.signer) !== true) ||
        stamp !== fileVersion(inspectPath(path, 'isFile'))) throw unavailable();
    return stamp;
  } finally {
    await file.close();
  }
}

// ローカル Runner の起動コードだけがこのアダプターを渡す。登録の読み取りは
// 有効な登録と証明書から現在の本人性を返し、実行環境は独立に確認する。
// readRegisteredTarget を渡す場合は、非同期で所有者設定と現行登録を照合する。
// evaluateGrant は完全な scope の現行承認を同期的に検証する。
// approved executable の null は確認済みの未導入を表す。
export function createProviderSetupCoordinator({
  readRegisteredIdentity, readRegisteredTarget, readExecutionContext, evaluateGrant, readApprovedExecutable,
  verifyExistingExecutable, probeAccount, verifySigner,
}, runtimeOptions = {}) {
  const { platform = process.platform, arch = process.arch, inspectPath = inspect,
    files = { open, readdir }, fetch: fetchRelease = globalThis.fetch,
    clock = Date.now } = runtimeOptions;
  if (platform !== 'win32' || arch !== 'x64' || ![
    readRegisteredIdentity, readExecutionContext, evaluateGrant, readApprovedExecutable,
    verifyExistingExecutable, probeAccount,
  ].every(adapter => typeof adapter === 'function') ||
      (readRegisteredTarget !== undefined && typeof readRegisteredTarget !== 'function')) throw unavailable();

  function readIdentity() {
    const registered = readRegisteredIdentity();
    const execution = readExecutionContext();
    const current = Object.fromEntries(identityFields.map(field => [field, registered?.[field]]));
    if (current.installMode !== 'user' ||
        !Object.values(current).every(value => typeof value === 'string' && value && value.trim() === value) ||
        !publicFields.every(field => safeId.test(current[field])) ||
        !contextFields.every(field => current[field] === execution?.[field]) ||
        localPath(current.userDataDirectory) !== current.userDataDirectory ||
        parse(current.userDataDirectory).root === current.userDataDirectory) throw unavailable();
    return Object.freeze(current);
  }

  const identity = readIdentity();
  const directory = identity.userDataDirectory;
  const directoryStamp = fileIdentity(inspectPath(directory, 'isDirectory'));
  let closed = false;

  function currentIdentity() {
    try {
      if (closed) return null;
      const current = readIdentity();
      if (identityFields.every(field => current[field] === identity[field]) &&
          fileIdentity(inspectPath(directory, 'isDirectory')) === directoryStamp) return identity;
    } catch {
      // 読み取り不能もアクセス拒否として扱う。
    }
    return null;
  }

  function permits(release) {
    if (!currentIdentity()) return false;
    const { provider, version, digest } = release;
    try {
      return evaluateGrant(Object.freeze({ ...identity, provider, version, digest, operation: 'provider-setup' })) === true;
    } catch {
      return false;
    }
  }

  if (!directoryStamp || !PROVIDER_RELEASE_CATALOG.some(permits)) throw unavailable();
  const observations = readRegisteredTarget && createProviderObservationStore({
    readRegisteredIdentity: currentIdentity, evaluateGrant,
  }, { clock });

  async function registrationCurrent() {
    try {
      const target = await readRegisteredTarget();
      if (target && ['runnerId', 'endpointId', 'profileId', 'certificateFingerprint'].every(
        field => target[field] === identity[field],
      )) return true;
    } catch {
      // An unavailable binding cannot confirm the target.
    }
    for (const provider of releases.keys()) observations.discard(provider);
    return false;
  }

  function discardRecheck(provider) {
    const release = releases.get(provider);
    if (!release || !permits(release)) return;
    const { version, digest } = release;
    if (evaluateGrant({ ...identity, provider, version, digest, operation: 'provider-account-consent' }) === true) {
      observations.discard(provider);
    }
  }

  async function resolve(provider) {
    const release = releases.get(provider);
    if (!release || (observations && !await registrationCurrent()) || !permits(release)) return;
    const { version, digest } = release;
    const grantScope = { ...identity, provider, version, digest };
    const accountScope = { ...grantScope, operation: 'provider-account-consent' };
    const issuedAtMs = observations ? clock() : undefined;
    const observationId = observations ? randomUUID() : undefined;
    const scope = { provider, identity };
    const approved = await readApprovedExecutable(scope);
    const managedRoot = join(directory, 'provider-bootstrap');
    const executable = approved ?? join(managedRoot, provider, release.version, filenames[provider]);
    let installed;
    let verifiedStamp;
    let approvedStamp;
    if (approved === null) {
      verifiedStamp = await managedCli(executable, release, inspectPath, files, verifySigner);
      installed = Boolean(verifiedStamp);
    } else {
      if (localPath(approved) !== approved || inside(managedRoot, approved) || !/\.exe$/iu.test(approved)) return;
      approvedStamp = fileVersion(inspectPath(approved, 'isFile'));
      installed = await verifyExistingExecutable({ ...scope, executablePath: approved, release }) === true;
      if (!installed || approvedStamp !== fileVersion(inspectPath(approved, 'isFile'))) return;
      verifiedStamp = approvedStamp;
    }
    if (!permits(release)) return;

    const runtime = createProviderSetupRuntime({
      readRegisteredIdentity: currentIdentity,
      readExecutionContext,
      evaluateGrant,
      async readApprovedExecutable(request) {
        const current = await readApprovedExecutable(request);
        if (current !== approved || (approved !== null && approvedStamp !== fileVersion(inspectPath(approved, 'isFile')))) {
          throw unavailable();
        }
        return current;
      },
      verifyExistingExecutable, verifySigner,
      async probeAccount(request) {
        if (observations && (!await registrationCurrent() || request.signal.aborted ||
            !permits(release) || evaluateGrant(accountScope) !== true)) throw unavailable();
        const { executablePath } = request;
        const stamp = fileVersion(inspectPath(executablePath, 'isFile'));
        if (!stamp || (observations && stamp !== verifiedStamp) ||
            (approved !== null && (executablePath !== approved || stamp !== approvedStamp))) {
          throw unavailable();
        }
        const state = await probeAccount(request);
        if (stamp !== fileVersion(inspectPath(executablePath, 'isFile'))) throw unavailable();
        return state;
      },
    }, {
      ...runtimeOptions,
      fetch(url, options) {
        if (installed) throw unavailable();
        return fetchRelease(url, options);
      },
    });
    return {
      identity,
      cli: installed ? 'installed' : 'missing',
      ...(observations && {
        async recordRecheck(state, isActive) {
          if (!await registrationCurrent() || !isActive()) return false;
          const accountState = accountStates.get(state);
          const missing = !installed && state === 'cli-required';
          if (!missing && !(installed && accountState &&
              verifiedStamp === fileVersion(inspectPath(executable, 'isFile')))) {
            discardRecheck(provider);
            return;
          }
          if (!permits(release) || evaluateGrant(accountScope) !== true) return false;
          const stamp = { id: observationId, issuedAtMs, expiresAtMs: issuedAtMs + PROVIDER_OBSERVATION_MAX_AGE_MS };
          if (observations.record({ ...stamp, scope: { ...grantScope, operation: 'provider-setup' },
            state: missing ? 'missing' : 'installed' }) && !missing) {
            observations.record({ ...stamp, scope: accountScope, state: accountState });
          }
        },
      }),
      service: {
        plan: requested => requested === provider ? runtime.plan(provider) : undefined,
        setup: requested => requested === provider ? runtime.setup(provider) : undefined,
        recommendAccountConsent: requested => requested === provider ? runtime.recommendAccountConsent(provider) : undefined,
      },
    };
  }

  const { runnerId, endpointId, profileId } = identity;
  return Object.freeze({ resolve, runnerId, close() { closed = true; },
    ...(observations && {
      providerStateTarget: Object.freeze({ runnerId, endpointId, profileId }),
      discardRecheck,
      async readProviderObservation(target) {
        if (!publicFields.every(field => target?.[field] === identity[field]) || !await registrationCurrent()) return null;
        return observations.read(target);
      },
    }),
  });
}
