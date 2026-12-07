import { readFileSync } from 'node:fs';
import { createRunnerServer } from '../local-runner/transport.mjs';
import { loadData } from './storage/store.mjs';

export function createRegisteredReviewListener(dataPath, { reviewIntake, openRegisteredQueue }) {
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
    });
    return { port: Number(port), server, closeQueue: () => queue.close(),
      startReconciliation: () => reviewIntake.startRegisteredReconciliation(readTasks) };
  } catch (error) {
    queue.close();
    throw error;
  }
}
