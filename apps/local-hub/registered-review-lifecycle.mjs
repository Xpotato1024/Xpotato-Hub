import { once } from 'node:events';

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
