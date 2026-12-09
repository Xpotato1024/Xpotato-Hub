import { randomUUID, X509Certificate } from 'node:crypto';
import { once } from 'node:events';
import { createServer as createHttpsServer } from 'node:https';
import { TLSSocket } from 'node:tls';
import { createRunnerServer } from '../local-runner/transport.mjs';
import { createOwnerSetupHandler } from './owner-setup.mjs';
import { createRegisteredProviderDiagnosticListener, createRegisteredReviewListener, readRegisteredListenerSettings } from './registered-review-listener.mjs';
import { createServer, loadInstalledProviderOptions, loadLocalReviewOptions, validateInstalledProviderData } from './server.mjs';

/**
 * @typedef {object} HubDiagnosticSettings
 * @property {number} port
 * @property {Parameters<typeof createRegisteredProviderDiagnosticListener>[1]} tls
 * @property {Parameters<typeof createRegisteredProviderDiagnosticListener>[2]} pinnedTarget
 * @property {() => Parameters<typeof createRegisteredProviderDiagnosticListener>[0] & {close(): void}} openQueue
 *
 * @typedef {object} HubEnrollmentSettings
 * @property {number} port
 * @property {() => {createListener(options: {enrollmentOnly: true}): import('node:https').Server, close(): void}} open
 *
 * @typedef {object} VerifiedEnrollmentHandoff
 * @property {number} port
 * @property {string} queuePath
 * @property {string} queueId
 * @property {{key: string | Buffer, cert: string | Buffer}} tls
 *
 * @typedef {object} HubStartupSettings
 * @property {import('./registered-review-listener.mjs').RegisteredListenerSettings | null} registration
 * @property {HubDiagnosticSettings} [diagnostic]
 * @property {HubEnrollmentSettings} [enrollment]
 * @property {NonNullable<Parameters<typeof createServer>[1]> & Partial<Pick<Awaited<ReturnType<typeof loadLocalReviewOptions>>, 'openRegisteredQueue' | 'providerRegistration'>> & {readBoundProviderObservations?: Parameters<typeof createRegisteredReviewListener>[1]['readBoundProviderObservations']}} webOptions
 */

// The installed launcher supplies an in-process reader only after it can verify
// the installation owner, queue path and identity, server TLS and enrollment port.
export function createInstalledHubStartup(signal, {
  readVerifiedEnrollment,
  // Stock SEA and MSIX leave this unset until a trusted HTTPS ingress adapter exists.
  openVerifiedOwnerSetup,
  /** @type {OwnerSetupTlsContext | undefined} */
  ownerSetupTlsContext = undefined,
  loadReviewOptions = loadLocalReviewOptions,
  loadProviderOptions = loadInstalledProviderOptions,
  validateProviderData = validateInstalledProviderData,
  createListener = createRegisteredReviewListener,
  createDiagnosticListener = createRegisteredProviderDiagnosticListener,
  createWebServer = createServer,
} = {}) {
  const lifecycle = createRegisteredReviewLifecycle(signal);
  const ownerStartupController = new globalThis.AbortController();
  let failureMessage;
  let ownerSetup;
  let stopping;
  const stopOnAbort = () => { void startup.stop().catch(() => {}); };
  const startup = {
    get failureMessage() { return failureMessage; },
    /**
     * Pass settings already verified by the caller. Omit them for SEA environment configuration.
     * The adapter supplies an independently verified installation identity and mTLS credentials.
     * Its open() acquires the shared queue and returns an unbound common Runner listener
     * factory. Enrollment decisions remain with the listener and queue authorities.
     * If open() throws, the adapter releases its acquisitions.
     * @param {HubStartupSettings} [settings]
     */
    async start({ dataPath, executable, port, deviceProfilesPath, providerMode = false }, settings) {
      if (signal.aborted) return;
      const registered = providerMode || (settings === undefined
        ? Object.keys(process.env).some(name => /^HUB_REVIEW_REGISTERED_/i.test(name))
        : settings.registration !== null);
      const diagnostic = settings?.diagnostic;
      const enrollment = settings?.enrollment;
      const useHandoff = settings === undefined && !registered && readVerifiedEnrollment !== undefined;
      if (enrollment !== undefined) {
        failureMessage = 'Could not configure the installed Runner enrollment listener.';
        if (registered || diagnostic !== undefined ||
            Object.keys(process.env).some(name => /^HUB_REVIEW_REGISTERED_/i.test(name)) ||
            !settings.webOptions || settings.webOptions.openRegisteredQueue !== undefined ||
            settings.webOptions.providerRegistration !== undefined ||
            !enrollment || !Number.isInteger(enrollment.port) ||
            (enrollment.port !== 0 && (enrollment.port < 1024 || enrollment.port > 65535)) ||
            typeof enrollment.open !== 'function') {
          throw new Error(failureMessage);
        }
      }
      if (diagnostic !== undefined) {
        failureMessage = 'Could not configure the local provider diagnostic listener.';
        if (registered || !diagnostic || !Number.isInteger(diagnostic.port) ||
            (diagnostic.port !== 0 && (diagnostic.port < 1024 || diagnostic.port > 65535)) ||
            typeof diagnostic.openQueue !== 'function' ||
            !diagnostic.tls?.key || !diagnostic.tls?.cert) {
          throw new Error(failureMessage);
        }
      }
      failureMessage = providerMode
        ? 'Could not start installed provider mode. Check protected provisioning, active Runner enrollment and existing owner/TLS settings.'
        : registered
          ? 'Could not configure registered Runner review. Check the complete local bridge configuration.'
          : 'Could not configure local review. Check HUB_LOCAL_REVIEW_REPOSITORY.';
      const provider = providerMode ? await loadProviderOptions({ executable }, process.env) : undefined;
      if (provider) {
        dataPath = provider.dataPath;
        await validateProviderData(dataPath);
      }
      const reviewOptions = provider?.webOptions ?? settings?.webOptions ?? await loadReviewOptions({
        requireRegistered: registered,
        installedLaunch: { executable, dataPath },
      });
      if (signal.aborted) return;
      if (registered) {
        const registration = providerMode || settings === undefined ? readRegisteredListenerSettings(process.env) : settings.registration;
        await lifecycle.start(createListener, dataPath, reviewOptions, registration);
        if (signal.aborted) return;
      }

      const bridge = lifecycle.listener;
      failureMessage = 'Could not serve the application on the requested loopback port.';
      const codexLogin = reviewOptions.verifyCodexOwner ? await bridge?.startCodexLogin?.() : undefined;
      if (signal.aborted) return;
      const webOptions = !providerMode && settings === undefined ? {
        ...reviewOptions,
        runnerSnapshotPath: process.env.HUB_RUNNER_PILOT_SNAPSHOT,
        runnerScheduleDbPath: process.env.HUB_RUNNER_SCHEDULE_DB,
        deviceProfilesPath,
      } : reviewOptions;
      let enrollmentServer;
      const server = createWebServer(dataPath, {
        ...webOptions,
        readRegisteredProviderTarget: bridge?.readRegisteredProviderTarget,
        codexLogin,
        ...(enrollment || useHandoff ? { isEnrollmentListening: () => enrollmentServer?.listening === true } : {}),
      });
      const completeStartup = async (listeners = {}) => {
        const lifetime = lifecycle.waitForClose();
        const result = { server, bridge, ...listeners, lifetime };
        if (typeof openVerifiedOwnerSetup !== 'function' || ownerSetupTlsContext === undefined) return result;
        // Abort can reject the lifetime while the adapter is still opening.
        void lifetime.catch(() => {});
        if (signal.aborted || stopping) {
          await this.stop();
          return;
        }
        signal.addEventListener('abort', stopOnAbort, { once: true });
        ownerSetup ??= Promise.resolve().then(() => startOwnerSetup(
          openVerifiedOwnerSetup,
          ownerSetupTlsContext,
          { dataPath, executable, signal },
          () => !signal.aborted && !stopping && !lifecycle.stopping,
          ownerStartupController,
        ));
        const session = await ownerSetup;
        if (signal.aborted || lifecycle.stopping) {
          await this.stop();
          return;
        }
        return session ? { ...result, ownerSetupServer: session.server } : result;
      };
      if (diagnostic) {
        let started = false;
        try {
          failureMessage = 'Could not start the local provider diagnostic listener.';
          const queue = diagnostic.openQueue();
          lifecycle.setAuxiliaryQueueCleanup(() => queue.close());
          if (signal.aborted) return;
          const diagnosticServer = createDiagnosticListener(queue, diagnostic.tls, diagnostic.pinnedTarget);
          if (signal.aborted) return;
          await lifecycle.listen(diagnosticServer, diagnostic.port);
          if (signal.aborted) return;
          failureMessage = 'Could not serve the application on the requested loopback port.';
          await lifecycle.listen(server, port);
          if (signal.aborted) return;
          started = true;
          return completeStartup({ diagnosticServer });
        } finally {
          if (!started) await this.stop();
        }
      }
      if (enrollment || useHandoff) {
        let started = false;
        try {
          const enrollmentSettings = enrollment ?? await resolveEnrollmentHandoff(readVerifiedEnrollment,
            { dataPath, executable }, port, reviewOptions);
          if (signal.aborted || lifecycle.stopping) return;
          if (enrollmentSettings) enrollmentServer = await lifecycle.startEnrollment(enrollmentSettings);
          if (signal.aborted || lifecycle.stopping) return;
          await lifecycle.listen(server, port);
          if (signal.aborted || lifecycle.stopping) return;
          started = true;
          return completeStartup({ enrollmentServer });
        } finally {
          if (!started) await this.stop();
        }
      }
      await lifecycle.listen(server, port);
      lifecycle.startReconciliation();
      return completeStartup();
    },
    stop() {
      stopping ??= Promise.resolve().then(async () => {
        try {
          const results = await Promise.allSettled([
            lifecycle.stop(),
            ownerSetup?.then(session => session?.close()),
          ]);
          for (const result of results) {
            if (result.status === 'rejected') throw result.reason;
          }
        } finally {
          lifecycle.closeQueue();
        }
      });
      ownerStartupController.abort();
      signal.removeEventListener('abort', stopOnAbort);
      return stopping;
    },
  };
  return startup;
}

/**
 * @typedef {object} OwnerSetupTlsContext
 * @property {string | Buffer} key
 * @property {string | Buffer} cert
 * @property {string | Buffer} ca 信頼するクライアント CA 証明書
 * @property {string} clientCertificateFingerprint256 X509Certificate.fingerprint256 の値
 *
 * @typedef {Pick<Parameters<typeof createOwnerSetupHandler>[1], 'origin'> & {browser: Parameters<typeof createOwnerSetupHandler>[0]}} VerifiedOwnerSetup
 */

/**
 * The installed lifecycle owns the startup session. The trusted adapter passes
 * its reader to openFirstOwnerRegistration and owns installer consent.
 * The listener verifies ingress on each request.
 * Register cleanup immediately after each acquisition, before open can fail.
 * @param {(launch: {dataPath: string, executable: string, signal: AbortSignal},
 *   onCleanup: (cleanup: () => void | Promise<void>) => void,
 *   readStartupSession: () => Readonly<{id: string, signal: AbortSignal}> | undefined) =>
 *   VerifiedOwnerSetup | undefined | Promise<VerifiedOwnerSetup | undefined>} open
 * @param {OwnerSetupTlsContext} tls
 * @param {{dataPath: string, executable: string, signal: AbortSignal}} launch
 * @param {() => boolean} canBind
 * @param {AbortController} startupController
 */
async function startOwnerSetup(open, tls, launch, canBind, startupController) {
  if (!tls || !canBind()) return;
  const cleanups = [];
  /** @type {Set<import('node:net').Socket>} */
  const sockets = new Set();
  let server;
  let closing;
  const close = () => closing ??= (async () => {
    if (server) await new Promise(resolve => {
      server.close(() => resolve());
      for (const socket of sockets) socket.destroy();
    });
    let cleanupFailed = false;
    for (const cleanup of cleanups.reverse()) {
      try {
        await cleanup();
      } catch {
        cleanupFailed = true;
      }
    }
    if (cleanupFailed) throw new Error('Could not release the installed owner setup resources.');
  })();

  let started = false;
  try {
    const { key, cert, ca, clientCertificateFingerprint256 } = tls;
    if (![key, cert, ca].every(value => (typeof value === 'string' || Buffer.isBuffer(value)) && value.length > 0) ||
        typeof clientCertificateFingerprint256 !== 'string' ||
        !/^[0-9A-F]{2}(?::[0-9A-F]{2}){31}$/.test(clientCertificateFingerprint256)) return;
    const trustedClientCA = new X509Certificate(ca).toString();
    const startupSession = Object.freeze({ id: randomUUID(), signal: startupController.signal });
    const readStartupSession = () =>
      canBind() && !startupSession.signal.aborted ? startupSession : undefined;
    const setup = await open(launch, cleanup => { cleanups.push(cleanup); }, readStartupSession);
    if (!setup || !canBind()) return;
    if (typeof setup.browser?.exchange !== 'function' || typeof setup.browser?.finish !== 'function') return;
    const handler = createOwnerSetupHandler(setup.browser, {
      origin: setup.origin,
      verifyPrivateIngress({ socket }) {
        return socket instanceof TLSSocket && socket.authorized === true &&
          socket.getPeerX509Certificate()?.fingerprint256 === clientCertificateFingerprint256;
      },
    });
    server = createHttpsServer({
      key,
      cert,
      ca: trustedClientCA,
      requestCert: true,
      rejectUnauthorized: true,
    }, handler);
    server.once('close', () => startupController.abort());
    server.on('connection', socket => {
      sockets.add(socket);
      socket.once('close', () => sockets.delete(socket));
    });
    await once(server.listen({ host: '127.0.0.1', port: 0 }), 'listening');
    if (!canBind()) return;
    started = true;
    return { server, close };
  } catch {
    // Keep the UI and Runner available. Adapter errors can contain installation details.
  } finally {
    if (!started) {
      startupController.abort();
      await close().catch(() => {});
    }
  }
}

/**
 * @param {(launch: {dataPath: string, executable: string}) =>
 *   VerifiedEnrollmentHandoff | undefined | Promise<VerifiedEnrollmentHandoff | undefined>} readVerifiedEnrollment
 */
async function resolveEnrollmentHandoff(readVerifiedEnrollment, launch, webPort, reviewOptions) {
  if (reviewOptions.openRegisteredQueue !== undefined || reviewOptions.providerRegistration !== undefined) return;
  try {
    const handoff = await readVerifiedEnrollment(launch);
    if (!handoff) return;
    const { port, queuePath, queueId, tls: { key, cert } = {} } = handoff;
    if (!Number.isInteger(port) || port < 1024 || port > 65535 || port === webPort ||
        typeof queuePath !== 'string' || typeof queueId !== 'string' || !queueId ||
        !(typeof key === 'string' || Buffer.isBuffer(key)) || !key.length ||
        !(typeof cert === 'string' || Buffer.isBuffer(cert)) || !cert.length) return;
    const { openExistingCorrectionQueue } = await import('../local-runner/storage.mjs');
    return {
      port,
      open() {
        const queue = openExistingCorrectionQueue(queuePath, { initialize: false });
        try {
          if (queue.correctionQueueId() !== queueId) throw new Error('Runner enrollment queue identity mismatch.');
          return {
            createListener: options => createRunnerServer(queue, { key, cert }, options),
            close: () => queue.close(),
          };
        } catch (error) {
          queue.close();
          throw error;
        }
      },
    };
  } catch {
    // Keep the Web UI available and omit adapter errors, which can contain installation details.
    return;
  }
}

export function createRegisteredReviewLifecycle(signal) {
  let listener;
  let stopReconciliation;
  let closeAuxiliaryQueue;
  let stopping;
  const servers = [];
  const pendingBindings = new Set();
  const listen = async (server, port) => {
    servers.push(server);
    let binding;
    try {
      binding = once(server.listen({ host: '127.0.0.1', port }), 'listening');
      pendingBindings.add(binding);
      await binding;
    } catch (error) {
      if (!server.listening) servers.splice(servers.indexOf(server), 1);
      throw error;
    } finally {
      pendingBindings.delete(binding);
    }
  };
  const releaseAuxiliaryQueue = () => {
    const cleanup = closeAuxiliaryQueue;
    closeAuxiliaryQueue = undefined;
    cleanup?.();
  };

  return {
    get listener() { return listener; },
    get stopping() { return stopping !== undefined; },
    async startEnrollment({ port, open }) {
      if (signal.aborted || stopping) return;
      try {
        const session = open();
        closeAuxiliaryQueue = () => session.close();
        if (signal.aborted || stopping) return;
        const server = session.createListener({ enrollmentOnly: true });
        if (signal.aborted || stopping) return;
        await listen(server, port);
        return server;
      } catch {
        releaseAuxiliaryQueue();
      }
    },
    async start(createListener, dataPath, reviewOptions, registration) {
      // Keep the listener available for cleanup even if binding fails.
      listener = createListener(dataPath, reviewOptions, registration);
      if (listener.checkStartupAuthority) await listener.checkStartupAuthority();
      if (!signal.aborted) await listen(listener.server, listener.port);
    },
    listen,
    setAuxiliaryQueueCleanup(cleanup) { closeAuxiliaryQueue = cleanup; },
    startReconciliation() {
      if (!signal.aborted) stopReconciliation = listener?.startReconciliation();
    },
    waitForClose() {
      return Promise.race(servers.map(server => once(server, 'close', { signal })));
    },
    stop() {
      stopping ??= (async () => {
        if (pendingBindings.size) await Promise.allSettled(pendingBindings);
        const results = await Promise.allSettled([(async () => stopReconciliation?.())(), ...servers.filter(server => server.listening).map(server =>
          new Promise(resolve => server.close(resolve)))]);
        return results.map(result => {
          if (result.status === 'rejected') throw result.reason;
          return result.value;
        });
      })();
      return stopping;
    },
    closeQueue() {
      releaseAuxiliaryQueue();
      listener?.closeQueue();
    },
  };
}
