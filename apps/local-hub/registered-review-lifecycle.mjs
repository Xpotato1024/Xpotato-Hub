import { once } from 'node:events';
import { createRegisteredReviewListener, readRegisteredListenerSettings } from './registered-review-listener.mjs';
import { createServer, loadInstalledProviderOptions, loadLocalReviewOptions, validateInstalledProviderData } from './server.mjs';

/**
 * @typedef {object} HubStartupSettings
 * @property {import('./registered-review-listener.mjs').RegisteredListenerSettings | null} registration
 * @property {NonNullable<Parameters<typeof createServer>[1]> & Partial<Pick<Awaited<ReturnType<typeof loadLocalReviewOptions>>, 'openRegisteredQueue' | 'providerRegistration'>> & {readBoundProviderObservations?: Parameters<typeof createRegisteredReviewListener>[1]['readBoundProviderObservations']}} webOptions
 */

export function createInstalledHubStartup(signal, {
  loadReviewOptions = loadLocalReviewOptions,
  loadProviderOptions = loadInstalledProviderOptions,
  validateProviderData = validateInstalledProviderData,
  createListener = createRegisteredReviewListener,
  createWebServer = createServer,
} = {}) {
  const lifecycle = createRegisteredReviewLifecycle(signal);
  let failureMessage;
  return {
    get failureMessage() { return failureMessage; },
    /**
     * Pass settings already verified by the caller. Omit them for SEA environment configuration.
     * @param {HubStartupSettings} [settings]
     */
    async start({ dataPath, executable, port, deviceProfilesPath, providerMode = false }, settings) {
      if (signal.aborted) return;
      const registered = providerMode || (settings === undefined
        ? Object.keys(process.env).some(name => /^HUB_REVIEW_REGISTERED_/i.test(name))
        : settings.registration !== null);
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
  const servers = [];
  const listen = async (server, port) => {
    servers.push(server);
    await once(server.listen({ host: '127.0.0.1', port }), 'listening');
  };

  return {
    get listener() { return listener; },
    async start(createListener, dataPath, reviewOptions, registration) {
      // Keep the listener available for cleanup even if binding fails.
      listener = createListener(dataPath, reviewOptions, registration);
      if (listener.checkStartupAuthority) await listener.checkStartupAuthority();
      if (!signal.aborted) await listen(listener.server, listener.port);
    },
    listen,
    startReconciliation() {
      if (!signal.aborted) stopReconciliation = listener?.startReconciliation();
    },
    waitForClose() {
      return Promise.race(servers.map(server => once(server, 'close', { signal })));
    },
    async stop() {
      const results = await Promise.allSettled([(async () => stopReconciliation?.())(), ...servers.filter(server => server.listening).map(server =>
        new Promise(resolve => server.close(resolve)))]);
      return results.map(result => {
        if (result.status === 'rejected') throw result.reason;
        return result.value;
      });
    },
    closeQueue() { listener?.closeQueue(); },
  };
}
