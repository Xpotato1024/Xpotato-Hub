import { readFileSync } from 'node:fs';
import { fail } from '../local-runner/protocol.mjs';
import { createRunnerServer } from '../local-runner/transport.mjs';
import { loadData } from './storage/store.mjs';

export function createRegisteredReviewListener(dataPath, { reviewIntake, openRegisteredQueue, providerRegistration }) {
  const { HUB_REVIEW_REGISTERED_PORT: port, HUB_REVIEW_REGISTERED_TLS_KEY: key,
    HUB_REVIEW_REGISTERED_TLS_CERT: cert } = process.env;
  if (!/^(?:0|[1-9][0-9]{3,4})$/u.test(port ?? '') || (+port !== 0 && +port < 1024) ||
      +port > 65535 || ![key, cert].every(path => /^[a-z]:[\\/][^:]+$/iu.test(path ?? '')) ||
      typeof reviewIntake?.checkReviewBridge !== 'function' ||
      typeof reviewIntake.startRegisteredReconciliation !== 'function' || typeof openRegisteredQueue !== 'function') {
    throw new Error('Expected the local registered review listener configuration');
  }
  const queue = openRegisteredQueue();
  try {
    const readTasks = () => loadData(dataPath);
    const server = createRunnerServer(queue, { key: readFileSync(key), cert: readFileSync(cert) }, {
      correctionOnly: true,
      checkReviewBridge: (...args) => reviewIntake.checkReviewBridge(...args, readTasks),
      checkProviderRegistration: providerRegistration && (async identity => {
        const { runner, fingerprint, readSelector } = providerRegistration;
        if (identity.fingerprint !== fingerprint) fail(403, 'Runner is not authorized');
        const enrollment = queue.status(identity);
        if (enrollment.runner !== runner || enrollment.state !== 'active') fail(403, 'Runner is not authorized');
        const selector = await readSelector();
        // Use the queue that already backs this listener. Check enrollment after
        // the asynchronous selector read so revocation during it still applies.
        return queue.isWindowsProviderRegistered(identity, runner, selector);
      }),
    });
    const readRegisteredProviderTarget = providerRegistration && (async () => {
      const { runner, fingerprint, readSelector } = providerRegistration;
      const selector = await readSelector();
      const registration = queue.readWindowsProviderEnrollmentForDisplay(runner, fingerprint, selector);
      return registration === null ? null : { target: selector, registration };
    });
    return { port: Number(port), server, readRegisteredProviderTarget, closeQueue: () => queue.close(),
      startReconciliation: () => reviewIntake.startRegisteredReconciliation(readTasks) };
  } catch (error) {
    queue.close();
    throw error;
  }
}
