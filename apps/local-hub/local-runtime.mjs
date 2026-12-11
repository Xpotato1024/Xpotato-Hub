import { once } from 'node:events';
import { isAbsolute } from 'node:path';
import { lstat, realpath } from 'node:fs/promises';
import { createServer } from './server.mjs';
import { loadData } from './storage/store.mjs';
import { createHeadlessMcp } from './mcp/headless-launcher.mjs';

const isPort = value => Number.isInteger(value) && (value === 0 || (value >= 1024 && value <= 65535));
const open = (server, port) => once(server.listen({ host:'127.0.0.1', port }), 'listening');
const close = server => (server?.listening ? new Promise(resolve => server.close(resolve)) : Promise.resolve());

// Used by the ordinary source and SEA launchers. No configuration from argv,
// environment, requests or the database can create a trusted host adapter.
// An embedding owner-verified host may inject existing authorization, the
// existing Runner queue and TLS configuration, and one loopback Runner port.
export async function startLocalHubRuntime({ dataPath, port, viewerOptions, signal, trustedReview }, trustedObservation) {
  if (typeof dataPath !== 'string' || !isAbsolute(dataPath) || !isPort(port)) throw new TypeError('Invalid Hub startup options');
  if (viewerOptions?.readWorkerObservation !== undefined || viewerOptions?.readEndpointObservationCounts !== undefined ||
      viewerOptions?.readOnlyData !== undefined ||
      viewerOptions?.handleHostedMcp !== undefined) {
    throw new TypeError('Only the current local Hub may provide its observation reader');
  }
  if (trustedObservation !== undefined && (!isPort(trustedObservation?.port) ||
      !trustedObservation.host?.workerObservation || !trustedObservation.tls)) throw new TypeError('Invalid observation host adapter');
  if (trustedObservation !== undefined) {
    const [physical, entry] = await Promise.all([realpath(dataPath), lstat(dataPath)]);
    // Safe aliases are still wrong for an authority path. This is only a
    // path identity check; the embedding host must prove private native
    // storage and writer isolation before turning observation on.
    if (physical !== dataPath || !entry.isFile() || entry.nlink !== 1) {
      throw new TypeError('Observation requires one canonical local Hub ledger');
    }
  }
  await loadData(dataPath);
  if (signal?.aborted) return null;
  const reviewIngress = trustedReview === undefined ? undefined :
    await (await import('./trusted-review-ingress.mjs')).createTrustedReviewIngress(trustedReview);
  if (signal?.aborted) return null;
  const authority = trustedObservation === undefined ? null : createHeadlessMcp({ dataPath, host:trustedObservation.host, visibleProjectIds:viewerOptions?.visibleProjectIds });
  const runner = authority?.createRunnerTransport(trustedObservation.tls);
  const viewer = createServer(dataPath, { ...viewerOptions,
    ...(authority ? { readWorkerObservation:authority.readWorkerObservation,
      readEndpointObservationCounts:authority.readEndpointObservationCounts } : {}),
    ...(authority?.recordResidentBrief ? { handleHostedMcp:authority.handleRequest } : {}) }, reviewIngress);
  try {
    if (runner) await open(runner, trustedObservation.port);
    if (signal?.aborted) { await close(runner); return null; }
    await open(viewer, port);
  } catch (error) {
    await Promise.all([close(viewer), close(runner)]);
    throw error;
  }
  let stopping;
  const stop = () => {
    stopping ??= Promise.all([close(viewer), close(runner)]);
    return stopping;
  };
  const closed = once(viewer, 'close').then(async () => {
    await stop();
    signal?.removeEventListener('abort', stop);
  });
  runner?.once('close', stop);
  signal?.addEventListener('abort', stop, { once:true });
  if (signal?.aborted) void stop();
  return Object.freeze({ viewer, runner:runner ?? null,
    controller:authority?.controller ?? null, recordResidentBrief:authority?.recordResidentBrief ?? null,
    readWorkerObservation:authority?.readWorkerObservation ?? null, close:stop, closed });
}
