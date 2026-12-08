import { createPrivateKey, X509Certificate } from 'node:crypto';
import { once } from 'node:events';
import { join, parse } from 'node:path';
import { NativeProbeCleanupError, probeNativeAccount } from '../local-runner/provider-native-account-probes.mjs';
import { createProviderRegisteredContext } from '../local-runner/provider-registered-context.mjs';
import { PROVIDER_RELEASE_CATALOG } from '../local-runner/provider-release-catalog.mjs';
import { createProviderSetupGrantLookup } from '../local-runner/provider-setup-grants.mjs';
import { createWindowsExecutionReader } from '../local-runner/provider-windows-execution.mjs';
import { assembleWindowsProviderRegistration } from '../local-runner/provider-windows-registration.mjs';
import { httpsEndpoint, runnerRequest } from '../local-runner/transport.mjs';
import { inspect, localPath, version } from '../local-runner/workspace-paths.mjs';
import { createProviderSetupCoordinator } from './provider-setup-coordinator.mjs';

const host = '127.0.0.1';
const unavailable = () => new Error('Registered provider preview unavailable');
const safeId = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,99}$/u;

function canonical(path) {
  if (localPath(path) !== path || parse(path).root === path) throw unavailable();
  return path;
}

function pem(value) {
  if (typeof value === 'string' && value.trim()) return value;
  if (Buffer.isBuffer(value) && value.length) return Buffer.from(value);
  throw unavailable();
}

// 明示起動する R1 受入専用。verifyLaunchBoundary は実行ユーザー、プロファイル、
// 設定・キューの ACL と待受に到達できるローカルプロセスの境界を確認する。
// verifyOwnerDirectory は承認ディレクトリの祖先と承認ファイルも確認する。
// owner と grantOwnerId の対応は所有者が承認したローカル設定から渡す。
// 第2引数は信頼済みテストハーネスによる意図的な fixture 差し替え専用。
async function createRegisteredProviderSource({
  enabled, origin, owner, key, port, expectedIdentity, expectedExecution,
  applicationRoot, expectedOwnerSid,
  runnerTls, dbPath, protectedDirectory, grantOwnerId, windowsDirectory,
  codexHome, userProfile, appData, localAppData,
  verifyLaunchBoundary, verifyOwnerDirectory,
  readApprovedExecutable, verifyExistingExecutable, verifySigner,
  queueId, lookupProtectedGrant, readObservationAuthority, verifyProbeExecutable,
} = {}, {
  clock = Date.now, windowsOptions, ownerBindingWindowsOptions, spawnImpl, inspectPath, runnerAgent = false,
  registrationReader,
  grantLookup = createProviderSetupGrantLookup,
} = {}, { observationOnly = false } = {}) {
  let coordinator;
  const lifetime = new AbortController();
  const activeProbes = new Set();
  let probeCleanupError;
  let probeBoundaryFailed = false;
  let stopping;

  function stop() {
    if (stopping) return stopping;
    coordinator?.close();
    lifetime.abort();
    stopping = Promise.all([...activeProbes]).then(() => {
      // Include failures from probes whose cleanup deadline passed before stop().
      if (probeCleanupError) throw probeCleanupError;
    });
    return stopping;
  }

  try {
    if (enabled !== true || process.platform !== 'win32' || process.arch !== 'x64' ||
        typeof grantOwnerId !== 'string' || !safeId.test(grantOwnerId) ||
        ![observationOnly && readObservationAuthority ? readObservationAuthority : verifyLaunchBoundary,
          readApprovedExecutable, verifyExistingExecutable,
          observationOnly && lookupProtectedGrant ? lookupProtectedGrant : verifyOwnerDirectory]
          .every(fn => typeof fn === 'function')) throw unavailable();

    const identity = Object.freeze({ ...expectedIdentity });
    const execution = Object.freeze({ ...expectedExecution });
    if (expectedOwnerSid !== identity.executionIdentity) throw unavailable();
    const url = httpsEndpoint(runnerTls?.url);
    if (url.hostname !== host) throw unavailable();
    const tls = Object.freeze({ url: url.origin, ca: pem(runnerTls.ca), cert: pem(runnerTls.cert), key: pem(runnerTls.key) });
    const cert = new X509Certificate(tls.cert);
    if (cert.fingerprint256 !== identity.certificateFingerprint ||
        !cert.checkPrivateKey(createPrivateKey(tls.key))) throw unavailable();

    const env = Object.freeze({
      SystemRoot: canonical(windowsDirectory), USERPROFILE: canonical(userProfile),
      APPDATA: canonical(appData), LOCALAPPDATA: canonical(localAppData),
    });
    const boundary = Object.freeze({
      identity, execution, owner, grantOwnerId, origin, host, port, runnerUrl: tls.url,
      applicationRoot: canonical(applicationRoot), expectedOwnerSid,
      dbPath: canonical(dbPath), protectedDirectory: canonical(protectedDirectory),
      codexHome: observationOnly ? undefined : canonical(codexHome), env,
    });
    function trusted() {
      try {
        return !probeBoundaryFailed && (observationOnly && readObservationAuthority
          ? true : verifyLaunchBoundary(boundary) === true);
      } catch {
        return false;
      }
    }
    const grantPath = join(boundary.protectedDirectory, 'provider-setup-grants.json');
    const verifyGrants = directory => verifyOwnerDirectory(directory, grantPath, grantOwnerId) === true;
    const protectedLookup = observationOnly && lookupProtectedGrant;
    if (!trusted() || (!protectedLookup && !verifyGrants(boundary.protectedDirectory))) throw unavailable();

    const registration = await assembleWindowsProviderRegistration({
      applicationRoot: boundary.applicationRoot, expectedOwnerSid, enrolledTarget: identity,
      dbPath: boundary.dbPath, certificate: tls.cert, queueId,
    }, { windowsOptions: ownerBindingWindowsOptions, registrationReader, clock });
    const readExecution = createWindowsExecutionReader({
      windowsDirectory: env.SystemRoot, expectedExecution: execution,
    }, windowsOptions);
    const lookup = protectedLookup || grantLookup({
      protectedDirectory: boundary.protectedDirectory, verifyOwnerDirectory: verifyGrants,
    }, { clock });
    if (!registration || !lookup) throw unavailable();

    const requestRunner = (action, body) => runnerRequest(tls, action, body, runnerAgent, lifetime.signal);
    let startupStatus;
    if (observationOnly) {
      if (readObservationAuthority && !await readObservationAuthority()) throw unavailable();
      const { registered } = await requestRunner('provider-registration-status', {});
      if (registered !== true) throw unavailable();
      startupStatus = registration.readRegistrationStatus({
        runner: identity.runnerId, fingerprint: identity.certificateFingerprint,
      });
    } else {
      startupStatus = await requestRunner('status', {});
    }
    const context = createProviderRegisteredContext({
      enabled, expectedIdentity: identity, startupStatus, readRegistrationStatus: registration.readRegistrationStatus,
      readLocalExecution: () => trusted() ? readExecution() : null,
      lookupGrant(scope) {
        const grant = lookup(scope);
        return grant?.grantedBy === grantOwnerId ? grant : null;
      },
    }, { clock });
    if (observationOnly && !context.readRegisteredIdentity()) throw unavailable();
    coordinator = createProviderSetupCoordinator({
      ...context,
      async readRegisteredTarget() {
        if (observationOnly && readObservationAuthority && !await readObservationAuthority()) return null;
        return registration.readRegisteredTarget();
      },
      readApprovedExecutable, verifyExistingExecutable, verifySigner,
      async probeAccount(request) {
        const signal = AbortSignal.any([request.signal, lifetime.signal]);
        if (observationOnly && verifyProbeExecutable) {
          try {
            const inspectFile = inspectPath ?? inspect;
            const stamp = version(inspectFile(request.executablePath, 'isFile'));
            if (!await verifyProbeExecutable(request.executablePath) ||
                (readObservationAuthority && !await readObservationAuthority()) || signal.aborted) throw unavailable();
            const release = PROVIDER_RELEASE_CATALOG.find(item => item.provider === request.provider);
            const scope = { ...identity, provider: release.provider, version: release.version, digest: release.digest };
            if (!context.evaluateGrant({ ...scope, operation: 'provider-setup' }) ||
                !context.evaluateGrant({ ...scope, operation: 'provider-account-consent' }) ||
                stamp !== version(inspectFile(request.executablePath, 'isFile'))) throw unavailable();
          } catch {
            probeBoundaryFailed = true;
            throw unavailable();
          }
        }
        const probe = probeNativeAccount({ ...request, signal }, { codexHome: boundary.codexHome, env, spawnImpl })
          .catch(error => {
            if (!(error instanceof NativeProbeCleanupError)) throw error;
            probeCleanupError = error;
            if (observationOnly) probeBoundaryFailed = true;
            return 'unknown';
          });
        activeProbes.add(probe);
        try {
          return await probe;
        } finally {
          activeProbes.delete(probe);
        }
      },
    }, {
      inspectPath, clock,
      fetch() { throw unavailable(); },
    });
    return { boundary, coordinator, identity, requestRunner, stop, trusted };
  } catch {
    await stop();
    throw unavailable();
  }
}

// Explicit one-shot call by the trusted Windows provisioning host. Uses the
// existing recheck and grants, with no HTTP preview server or login action.
export async function observeRegisteredProvider(config, provider, dependencies) {
  const release = PROVIDER_RELEASE_CATALOG.find(item => item.provider === provider && item.provider !== 'codex');
  if (!release || typeof config?.applicationRoot !== 'string' ||
      config.protectedDirectory !== join(config.applicationRoot, 'provider-authority') ||
      config.protectedDirectory !== config.expectedIdentity?.userDataDirectory) throw unavailable();
  const { coordinator, identity, requestRunner, stop, trusted } = await createRegisteredProviderSource(
    config, dependencies, { observationOnly: true },
  );
  try {
    const { runnerId, endpointId, profileId } = identity;
    const target = { runnerId, endpointId, profileId };
    const { ticket } = await requestRunner('provider-observation', {
      phase: 'begin', ...target, provider, version: release.version, digest: release.digest,
    });
    if (typeof ticket !== 'string' || !/^[0-9a-f-]{36}$/u.test(ticket) || !trusted()) throw unavailable();
    const binding = await coordinator.resolve(provider);
    if (!binding) return { recorded: false };
    const result = await binding.service.recommendAccountConsent(provider);
    if (result?.provider !== provider) return { recorded: false };
    await binding.recordRecheck(result.state, trusted);
    const observation = (await coordinator.readProviderObservations(target)).find(item => item.provider === provider);
    if (!observation || !trusted()) return { recorded: false };
    const { installation, account } = observation;
    const response = await requestRunner('provider-observation', { phase: 'finish', provider, ticket, installation, account });
    return { recorded: response.recorded === true };
  } catch {
    throw unavailable();
  } finally {
    await stop();
  }
}

export async function startRegisteredProviderPreview(config = {}, dependencies) {
  const { origin, owner, key, port } = config;
  if (!Number.isInteger(port) || port < 0 || port > 65535 ||
      typeof key !== 'string' || !/^[A-Za-z0-9_-]{43}$/u.test(key)) throw unavailable();
  const { boundary, coordinator, identity, stop: stopSource, trusted } = await createRegisteredProviderSource(config, dependencies);
  let preview;
  let stopping;
  const stop = () => stopping ??= Promise.all([stopSource(), preview?.stop()]).then(() => undefined);
  try {
    const { authPreview } = await import('./server.mjs');
    preview = authPreview({
      origin, owner, key, target: coordinator.runnerId, providerSetup: coordinator, setupReadOnly: true,
      spawnChild() { throw unavailable(); },
    });

    // 既存の所有者セッションを再利用し、旧ログイン・API 照会・導入の経路を公開しない。
    const { server } = preview;
    const [handle] = server.listeners('request');
    server.removeListener('request', handle);
    server.on('request', (req, res) => {
      if ((req.method === 'GET' && req.url === '/') ||
          (req.method === 'POST' && (req.url === '/api/session' ||
            /^\/api\/provider-setup\/(?:codex|google-antigravity|anthropic)\/(?:plan|recheck)$/u.test(req.url)))) {
        if (trusted()) handle(req, res);
        else res.writeHead(403, { 'Cache-Control': 'no-store' }).end();
      } else {
        res.writeHead(404, { 'Cache-Control': 'no-store' }).end();
      }
    });
    const listening = once(server, 'listening');
    server.listen({ host, port });
    await listening;
    return Object.freeze({ address: Object.freeze(server.address()), stop,
      providerStateTarget: coordinator.providerStateTarget,
      readProviderObservations: coordinator.readProviderObservations,
      // Installed Hub supplies its live, protected launch record. Keep the
      // execution and grant binding internal to the existing preview reader.
      async readBoundProviderObservations(record, protectedDirectory) {
        if (!record || record.queuePath !== boundary.dbPath || record.ownerSid !== boundary.expectedOwnerSid ||
            record.grantOwnerId !== boundary.grantOwnerId || protectedDirectory !== boundary.protectedDirectory ||
            protectedDirectory !== identity.userDataDirectory ||
            !['runnerId', 'endpointId', 'profileId', 'certificateFingerprint'].every(field =>
              record[field] === identity[field])) return [];
        return coordinator.readProviderObservations(coordinator.providerStateTarget);
      },
    });
  } catch {
    await stop();
    throw unavailable();
  }
}
