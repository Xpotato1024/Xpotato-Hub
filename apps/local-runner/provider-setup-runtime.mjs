import { createHash } from 'node:crypto';
import { renameSync } from 'node:fs';
import * as filesystem from 'node:fs/promises';
import { basename, dirname, join, parse } from 'node:path';
import { createProviderBootstrap } from './provider-bootstrap.mjs';
import { PROVIDER_RELEASE_CATALOG } from './provider-release-catalog.mjs';
import { createProviderReleaseFetch } from './provider-release-fetch.mjs';
import { createProviderSetupService } from './provider-setup-service.mjs';
import { identity as fileIdentity, inside, inspect, localPath, version as fileVersion } from './workspace-paths.mjs';

const RELEASES = new Map(PROVIDER_RELEASE_CATALOG.map((release) => [release.provider, release]));
const EXECUTABLES = Object.freeze({ codex: 'codex.exe', 'google-antigravity': 'agy.exe', anthropic: 'claude.exe' });
const CONTEXT_FIELDS = ['executionIdentity', 'profileId', 'installMode', 'userDataDirectory'];
const IDENTITY_FIELDS = ['endpointId', 'runnerId', 'certificateFingerprint', ...CONTEXT_FIELDS];
const ACCOUNT_STATES = new Set(['account-verified', 'auth-required', 'auth-rejected']);
const GRANT_CHECK_MS = 100;

function matches(fields, a, b) {
  return Boolean(a && b && fields.every((field) => a[field] === b[field]));
}

function canonical(path) {
  if (localPath(path) !== path || parse(path).root === path) throw new Error('Unsafe provider path');
  return path;
}

// Account consent can reuse an installed CLI without creating a lock or stage.
async function verifyManaged(files, inspectPath, path, release, signal) {
  const directory = dirname(path);
  if (!inspectPath(directory, 'isDirectory', { optional: true })) return null;
  const before = inspectPath(path, 'isFile');
  const names = await files.readdir(directory);
  if (before.size !== BigInt(release.size) || names.length !== 1 || names[0] !== basename(path)) {
    throw new Error('Managed provider executable is invalid');
  }
  const file = await files.open(path, 'r');
  try {
    if (fileVersion(await file.stat({ bigint: true })) !== fileVersion(before)) {
      throw new Error('Managed provider executable changed');
    }
    const hash = createHash(release.algorithm);
    const bytes = Buffer.alloc(64 * 1024);
    let offset = 0;
    while (offset < release.size) {
      signal.throwIfAborted();
      const { bytesRead } = await file.read(bytes, 0, Math.min(bytes.length, release.size - offset), offset);
      if (!bytesRead) throw new Error('Managed provider executable changed');
      hash.update(bytes.subarray(0, bytesRead));
      offset += bytesRead;
    }
    if (fileVersion(await file.stat({ bigint: true })) !== fileVersion(before)
      || hash.digest('hex') !== release.digest) throw new Error('Managed provider executable is invalid');
    return before;
  } finally {
    await file.close();
  }
}

// The first argument is local Runner wiring. Registration and grant reads must
// be synchronous and current. Execution context comes from the Runner's OS
// identity, profile and verified private per-user directory. The approved executable
// lookup returns null only for known absence. Its verifier attests ownership,
// provenance and compatibility. The account adapter performs only an account
// status check in that same context and returns a normalized state string.
// The second argument supplies offline fixture dependencies at construction.
export function createProviderSetupRuntime({
  readRegisteredIdentity, readExecutionContext, evaluateGrant, readApprovedExecutable,
  verifyExistingExecutable, probeAccount, verifySigner,
}, {
  fetch, files = filesystem, publish = renameSync, inspectPath = inspect,
  createBootstrap = createProviderBootstrap, platform = process.platform, arch = process.arch,
} = {}) {
  const transport = fetch ?? globalThis.fetch;
  function liveIdentity() {
    const current = readRegisteredIdentity();
    const identity = Object.fromEntries(IDENTITY_FIELDS.map((field) => [field, current?.[field]]));
    if (!IDENTITY_FIELDS.every((field) => typeof identity[field] === 'string' && identity[field].trim())
      || identity.installMode !== 'user' || !matches(CONTEXT_FIELDS, identity, readExecutionContext())) return null;
    canonical(identity.userDataDirectory);
    return Object.freeze(identity);
  }

  const supported = platform === 'win32' && arch === 'x64';
  let boundIdentity;
  if (supported) {
    try {
      boundIdentity = liveIdentity();
    } catch {
      // Construct a new runtime after the Runner establishes its registration.
    }
  }

  async function run(provider, accountConsent) {
    const release = RELEASES.get(provider);
    if (!release) return { state: 'unsupported-provider' };
    if (!boundIdentity) return { state: 'setup-denied', provider };

    const controller = new AbortController();
    let rootStamp;
    let executableStamp;
    let timer;
    let checkingAccount = accountConsent;

    function readIdentity() {
      if (controller.signal.aborted) return null;
      const current = liveIdentity();
      return matches(IDENTITY_FIELDS, boundIdentity, current) ? boundIdentity : null;
    }

    function checkGrant() {
      try {
        const identity = readIdentity();
        if (identity) {
          const scope = { ...identity, provider, version: release.version, digest: release.digest };
          if (evaluateGrant(Object.freeze({ ...scope, operation: 'provider-setup' })) === true
            && (!checkingAccount
              || evaluateGrant(Object.freeze({ ...scope, operation: 'provider-account-consent' })) === true)) return;
        }
      } catch {
        // Unknown registration or approval is a denial for this attempt.
      }
      controller.abort(new Error('Provider setup grant unavailable'));
    }

    function requireGrant() {
      checkGrant();
      controller.signal.throwIfAborted();
    }

    const fetchArtifact = createProviderReleaseFetch({
      fetch(url, options) {
        requireGrant();
        return transport(url, options);
      },
    });

    function checkRoot() {
      const current = fileIdentity(inspectPath(boundIdentity.userDataDirectory, 'isDirectory'));
      if (!current || (rootStamp !== undefined && current !== rootStamp)) throw new Error('Runner directory changed');
      rootStamp = current;
    }

    const service = createProviderSetupService({
      readRunnerIdentity: readIdentity,
      evaluateGrant,
      async findExistingCli({ identity }) {
        checkRoot();
        const managedRoot = join(identity.userDataDirectory, 'provider-bootstrap');
        const managed = join(managedRoot, provider, release.version, EXECUTABLES[provider]);
        const approved = await readApprovedExecutable({ provider, identity });
        requireGrant();
        if (approved === null) {
          if (!inspectPath(managedRoot, 'isDirectory', { optional: true })
            || !inspectPath(dirname(dirname(managed)), 'isDirectory', { optional: true })) return null;
          if (!accountConsent) {
            if (inspectPath(dirname(managed), 'isDirectory', { optional: true })) inspectPath(managed, 'isFile');
            return null;
          }
          executableStamp = await verifyManaged(files, inspectPath, managed, release, controller.signal);
          if (!executableStamp) return null;
          if (release.signer !== undefined && await verifySigner?.(managed, release.signer) !== true) {
            throw new Error('Managed provider signer is unverified');
          }
          return managed;
        }
        canonical(approved);
        if (inside(managedRoot, approved) || !/\.exe$/iu.test(approved)) throw new Error('Unsafe approved executable');
        executableStamp = inspectPath(approved, 'isFile');
        requireGrant();
        if (await verifyExistingExecutable({ provider, identity, executablePath: approved, release }) !== true) {
          throw new Error('Approved provider executable is unverified');
        }
        checkRoot();
        if (fileVersion(inspectPath(approved, 'isFile')) !== fileVersion(executableStamp)) {
          throw new Error('Approved provider executable changed');
        }
        return approved;
      },
      async probeAccount({ identity, executablePath }) {
        checkRoot();
        const current = inspectPath(executablePath, 'isFile');
        if (fileVersion(current) !== fileVersion(executableStamp)) throw new Error('Provider executable changed');
        checkingAccount = true;
        requireGrant();
        if (timer === undefined) {
          timer = setInterval(checkGrant, GRANT_CHECK_MS);
          timer.unref();
        }
        const state = await probeAccount({ provider, identity, executablePath, signal: controller.signal });
        return ACCOUNT_STATES.has(state) ? state : 'unknown';
      },
      fetchArtifact, verifySigner,
    }, (options) => {
      const bootstrap = createBootstrap({
        ...options, platform, arch,
        files: {
          ...files,
          rename(stage, destination) {
            checkRoot();
            inspectPath(join(stage, EXECUTABLES[provider]), 'isFile');
            requireGrant();
            return publish(stage, destination);
          },
        },
      });
      return {
        plan: bootstrap.plan,
        async install(plan) {
          checkRoot();
          requireGrant();
          timer = setInterval(checkGrant, GRANT_CHECK_MS);
          timer.unref();
          const result = await bootstrap.install(plan, { signal: controller.signal });
          requireGrant();
          executableStamp = inspectPath(result.executablePath, 'isFile');
          return result;
        },
      };
    });

    try {
      const result = accountConsent ? await service.recommendAccountConsent(provider) : await service.setup(provider);
      return controller.signal.aborted ? { state: 'setup-denied', provider } : result;
    } finally {
      clearInterval(timer);
    }
  }

  const service = createProviderSetupService({});
  return Object.freeze({
    plan: (provider) => supported ? service.plan(provider) : { state: 'unsupported-target' },
    setup: (provider) => run(provider, false),
    recommendAccountConsent: (provider) => run(provider, true),
  });
}
