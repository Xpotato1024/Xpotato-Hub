import { isLocalReviewRepo } from '../../public/model.mjs';

const trustedIngresses = new WeakSet();
export const isTrustedReviewIngress = value => trustedIngresses.has(value);

// The embedding host resolves a held grant and verifies the current external
// owner/operator for each operation. The authorizer must return literal true.
// Only the runtime supplies the task reader.
// Optional verifyHumanFeedback(offer, context) is an in-process host trust boundary.
// Submit requires x-human-feedback-person and x-human-feedback-proof headers.
// The host must independently verify that proof identifies the actual human author
// of this exact original, not merely trust those headers. offer contains the fresh
// scope, personId, proof, and feedbackDigest (SHA-256 of JSON.stringify(original)).
// Return exactly {scope, feedbackDigest, sourceId, personId, kind: 'human',
// observedAt, expiresAt}; sourceId is immutable and times are epoch milliseconds.
// No provider is configured by default and this contract extends no time limit.
export async function createTrustedReviewIngress(trustedReview) {
  if (trustedReview === undefined) return undefined;
  const { intakeOptions, authorize, verifyHumanFeedback, getRegisteredReviewAdapter } = trustedReview ?? {};
  if (typeof authorize !== 'function' || (verifyHumanFeedback !== undefined && typeof verifyHumanFeedback !== 'function') ||
      typeof getRegisteredReviewAdapter !== 'function' ||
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
      if (['authorization', 'proxy-authorization', 'cookie', 'x-human-feedback-person',
        'x-human-feedback-proof'].includes(name)) continue;
      headers[name] = Array.isArray(value) ? Object.freeze([...value]) : value;
    }
    const context = Object.freeze({ method: req.method, url: req.url, headers: Object.freeze(headers) });
    return intake.handle(req, { readTasks, reply, elevated: true,
      authorize: action => authorize(action, context),
      verifyHumanFeedback: verifyHumanFeedback && (offer => verifyHumanFeedback(offer, context)),
      humanPersonId: req.headers['x-human-feedback-person'],
      humanProof: req.headers['x-human-feedback-proof'], isReady });
  };
  trustedIngresses.add(ingress);
  return ingress;
}
