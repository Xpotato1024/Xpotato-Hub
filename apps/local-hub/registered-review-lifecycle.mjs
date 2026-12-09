import { once } from 'node:events';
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
 * @typedef {object} HubStartupSettings
 * @property {import('./registered-review-listener.mjs').RegisteredListenerSettings | null} registration
 * @property {HubDiagnosticSettings} [diagnostic]
 * @property {HubEnrollmentSettings} [enrollment]
 * @property {NonNullable<Parameters<typeof createServer>[1]> & Partial<Pick<Awaited<ReturnType<typeof loadLocalReviewOptions>>, 'openRegisteredQueue' | 'providerRegistration'>> & {readBoundProviderObservations?: Parameters<typeof createRegisteredReviewListener>[1]['readBoundProviderObservations']}} webOptions
 */

export function createInstalledHubStartup(signal, {
  loadReviewOptions = loadLocalReviewOptions,
  loadProviderOptions = loadInstalledProviderOptions,
  validateProviderData = validateInstalledProviderData,
  createListener = createRegisteredReviewListener,
  createDiagnosticListener = createRegisteredProviderDiagnosticListener,
  createWebServer = createServer,
} = {}) {
  const lifecycle = createRegisteredReviewLifecycle(signal);
  let failureMessage;
  return {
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
      const server = createWebServer(dataPath, {
        ...webOptions,
        readRegisteredProviderTarget: bridge?.readRegisteredProviderTarget,
        codexLogin,
      });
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
          return { server, bridge, diagnosticServer, lifetime: lifecycle.waitForClose() };
        } finally {
          if (!started) await this.stop();
        }
      }
      if (enrollment) {
        let started = false;
        try {
          const enrollmentServer = await lifecycle.startEnrollment(enrollment);
          if (signal.aborted || lifecycle.stopping) return;
          await lifecycle.listen(server, port);
          if (signal.aborted || lifecycle.stopping) return;
          const lifetime = lifecycle.waitForClose();
          started = true;
          return { server, bridge, enrollmentServer, lifetime };
        } finally {
          if (!started) await this.stop();
        }
      }
      await lifecycle.listen(server, port);
      lifecycle.startReconciliation();
      return { server, bridge, lifetime: lifecycle.waitForClose() };
    },
    async stop() {
      try {
        await lifecycle.stop();
      } finally {
        lifecycle.closeQueue();
      }
    },
  };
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
