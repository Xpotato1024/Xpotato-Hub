import { once } from 'node:events';
import { createRegisteredReviewListener } from './registered-review-listener.mjs';
import { createServer, loadLocalReviewOptions } from './server.mjs';

export function createInstalledHubStartup(signal, {
  loadReviewOptions = loadLocalReviewOptions,
  createListener = createRegisteredReviewListener,
  createWebServer = createServer,
} = {}) {
  const lifecycle = createRegisteredReviewLifecycle(signal);
  let failureMessage;
  return {
    get failureMessage() { return failureMessage; },
    async start({ dataPath, executable, port, deviceProfilesPath }) {
      if (signal.aborted) return;
      const registered = Object.keys(process.env).some(name => /^HUB_REVIEW_REGISTERED_/i.test(name));
      failureMessage = registered
        ? 'Could not configure registered Runner review. Check the complete local bridge configuration.'
        : 'Could not configure local review. Check HUB_LOCAL_REVIEW_REPOSITORY.';
      const reviewOptions = await loadReviewOptions({
        requireRegistered: registered,
        installedLaunch: { executable, dataPath },
      });
      if (signal.aborted) return;
      if (registered) {
        await lifecycle.start(createListener, dataPath, reviewOptions);
        if (signal.aborted) return;
      }

      const bridge = lifecycle.listener;
      failureMessage = 'Could not serve the application on the requested loopback port.';
      const codexLogin = reviewOptions.verifyCodexOwner ? await bridge?.startCodexLogin?.() : undefined;
      if (signal.aborted) return;
      const server = createWebServer(dataPath, {
        ...reviewOptions,
        readRegisteredProviderTarget: bridge?.readRegisteredProviderTarget,
        codexLogin,
        runnerSnapshotPath: process.env.HUB_RUNNER_PILOT_SNAPSHOT,
        runnerScheduleDbPath: process.env.HUB_RUNNER_SCHEDULE_DB,
        deviceProfilesPath,
      });
      await lifecycle.listen(server, port);
      lifecycle.startReconciliation();
      return { server, bridge, lifetime: lifecycle.waitForClose() };
    },
    async stop() {
      await lifecycle.stop();
      lifecycle.closeQueue();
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
    start(createListener, dataPath, reviewOptions) {
      // Keep the listener available for cleanup even if binding fails.
      listener = createListener(dataPath, reviewOptions);
      return listen(listener.server, listener.port);
    },
    listen,
    startReconciliation() {
      if (!signal.aborted) stopReconciliation = listener?.startReconciliation();
    },
    waitForClose() {
      return Promise.race(servers.map(server => once(server, 'close', { signal })));
    },
    stop() {
      return Promise.all([stopReconciliation?.(), ...servers.filter(server => server.listening).map(server =>
        new Promise(resolve => server.close(resolve)))]);
    },
    closeQueue() { listener?.closeQueue(); },
  };
}
