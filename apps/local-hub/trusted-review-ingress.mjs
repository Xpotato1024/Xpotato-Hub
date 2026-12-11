import { isLocalReviewRepo } from '../../public/model.mjs';

const trustedIngresses = new WeakSet();
export const isTrustedReviewIngress = value => trustedIngresses.has(value);

// The embedding host resolves a held grant and verifies the current external
// owner/operator for each operation. The authorizer must return literal true.
// Only the runtime supplies the task reader.
export async function createTrustedReviewIngress(trustedReview) {
  if (trustedReview === undefined) return undefined;
  const { intakeOptions, authorize, getRegisteredReviewAdapter } = trustedReview ?? {};
  if (typeof authorize !== 'function' || typeof getRegisteredReviewAdapter !== 'function' ||
      !isLocalReviewRepo(intakeOptions?.reviewRepo) ||
      typeof intakeOptions?.correction?.prepare !== 'function') {
    throw new TypeError('Invalid trusted review options');
  }
  const { isHeldRegisteredReviewAdapterReady } = await import('./registered-review-lifecycle.mjs');
  const { createLocalReviewIntake } = await import('./server.mjs');
  const registered = await getRegisteredReviewAdapter();
  const isReady = () => isHeldRegisteredReviewAdapterReady(registered);
  if (!isReady()) throw new TypeError('Trusted review requires a ready held registered adapter');
  const intake = await createLocalReviewIntake(intakeOptions, {
    getRegisteredReviewAdapter: () => registered,
  });
  const ingress = (req, { readTasks, reply }) => {
    // Capture request evidence independently of the intake action and never
    // disclose the intake bearer or ambient credentials to the host callback.
    const headers = Object.create(null);
    for (const [name, value] of Object.entries(req.headers)) {
      if (['authorization', 'proxy-authorization', 'cookie'].includes(name)) continue;
      headers[name] = Array.isArray(value) ? Object.freeze([...value]) : value;
    }
    const context = Object.freeze({ method: req.method, url: req.url, headers: Object.freeze(headers) });
    return intake.handle(req, { readTasks, reply, elevated: true,
      authorize: action => authorize(action, context), isReady });
  };
  trustedIngresses.add(ingress);
  return ingress;
}
