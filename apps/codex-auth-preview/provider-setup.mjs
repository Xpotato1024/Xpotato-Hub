import { randomBytes } from 'node:crypto';
import { PROVIDER_RELEASE_CATALOG } from '../local-runner/provider-release-catalog.mjs';

const flows = {
  codex: 'codex-chatgpt-device-code',
  'google-antigravity': 'antigravity-cli-login',
  anthropic: 'claude-cli-login',
};
const publicIdentity = ['runnerId', 'endpointId', 'profileId'];
const identityFields = [...publicIdentity, 'executionIdentity', 'certificateFingerprint', 'userDataDirectory', 'installMode'];
const safeId = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,99}$/;
const tokenPattern = /^[A-Za-z0-9_-]{43}$/;
const unavailable = { state: 'setup-unavailable' };

async function readConsent(req) {
  const length = Number(req.headers['content-length']);
  if (!(length > 0 && length <= 128) || req.headers['transfer-encoding'] !== undefined) return;
  let body = '';
  for await (const chunk of req) body += chunk.toString('utf8');
  try {
    const value = JSON.parse(body);
    if (value && Object.keys(value).length === 2 && typeof value.token === 'string' &&
        tokenPattern.test(value.token) && typeof value.consent === 'boolean') return value;
  } catch {
    // Treat malformed JSON like any other invalid consent.
  }
}

function releasePlan(release, plan) {
  const { provider, version, platform, arch, origin, size, algorithm, digest } = release;
  const expected = { provider, version, platform, arch, origin, size, installMode: 'user' };
  if (plan?.state !== 'setup-plan' || !Object.entries(expected).every(([field, value]) => plan[field] === value)) return;
  return { ...expected, algorithm, digest };
}

function publicResult(result, provider, action) {
  if (result?.provider !== provider) return unavailable;
  const { state, cli, flow } = result;
  if (['setup-denied', 'cli-unavailable', 'cli-required'].includes(state)) return { state };
  if (!['installed', 'reused'].includes(cli) || (action === 'account' && cli !== 'reused')) return unavailable;
  if (state === 'official-account-flow' && action === 'account' && flow === flows[provider]) return { state, cli, flow };
  if (['account-verified', 'account-denied', 'account-unknown'].includes(state) ||
      (state === 'account-consent-required' && action === 'confirm')) return { state, cli };
  return unavailable;
}

function setupIdentity(binding) {
  const identity = Object.fromEntries(identityFields.map(field => [field, binding?.identity?.[field]]));
  if (identity.installMode === 'user' &&
      Object.values(identity).every(value => typeof value === 'string' && value.trim()) &&
      publicIdentity.every(field => safeId.test(identity[field]))) return identity;
}

// resolve(provider) comes from the trusted Runner coordinator. It performs
// read-only inspection and returns { identity, cli, service }. The service
// must use the same bundled release catalog, stay bound to that full identity
// and recheck the live Runner grant through createProviderSetupService.
export function providerSetupRoutes(coordinator) {
  const routes = new Map();
  if (typeof coordinator?.resolve !== 'function') return routes;
  let current;
  let busy = false;

  for (const release of PROVIDER_RELEASE_CATALOG) {
    const { provider } = release;
    for (const action of ['plan', 'confirm', 'status', 'account', 'recheck']) {
      routes.set('/api/provider-setup/' + provider + '/' + action, async (req, { isActive, deadline }) => {
        const sameProvider = () => current?.provider === provider;
        if (action === 'status') return [200, sameProvider() ? current.result : { state: 'idle' }];
        if (action === 'recheck') {
          if (busy) return [409, { state: 'setup-busy' }];
          busy = true;
          try {
            const binding = await coordinator.resolve(provider);
            const identity = setupIdentity(binding);
            if (!isActive()) return [403, { error: 'denied' }];
            if (!identity || identity.runnerId !== coordinator.runnerId ||
                !['installed', 'missing'].includes(binding.cli) ||
                typeof binding.service?.recommendAccountConsent !== 'function') {
              coordinator.discardRecheck?.(provider);
              return [200, { state: 'setup-denied' }];
            }
            // This service operation requires both grants and only probes an
            // existing verified CLI. Its login recommendation is just data.
            const result = await binding.service.recommendAccountConsent(provider);
            const { state } = publicResult(result, provider, 'account');
            if (!isActive()) return [403, { error: 'denied' }];
            const recorded = await binding.recordRecheck?.(state, isActive);
            if (!isActive()) return [403, { error: 'denied' }];
            if (recorded === false) return [200, { state: 'setup-denied' }];
            return [200, { state: state === 'official-account-flow' ? 'auth-required' : state }];
          } catch {
            if (isActive()) coordinator.discardRecheck?.(provider);
            return [200, unavailable];
          } finally {
            busy = false;
          }
        }
        if (action === 'plan') {
          if (busy) return [409, sameProvider() ? current.result : { state: 'setup-busy' }];
          busy = true;
          current = { provider, result: { state: 'planning' } };
          try {
            const binding = await coordinator.resolve(provider);
            const identity = setupIdentity(binding);
            const { cli, service } = binding ?? {};
            const plan = releasePlan(release, service?.plan(provider));
            if (!isActive() || !plan || !identity || !['installed', 'missing'].includes(cli) ||
                typeof service.setup !== 'function' || typeof service.recommendAccountConsent !== 'function') {
              current.result = unavailable;
              return [200, unavailable];
            }
            const token = randomBytes(32).toString('base64url');
            const scope = Object.fromEntries(publicIdentity.map(field => [field, identity[field]]));
            const display = { ...scope, ...plan, cli };
            // Only the plan response carries this one-use confirmation token.
            current = { provider, service, display, token, deadline, result: { state: 'setup-plan', plan: display } };
            return [200, { ...current.result, token }];
          } catch {
            current.result = unavailable;
            return [200, unavailable];
          } finally {
            busy = false;
          }
        }

        const answer = await readConsent(req);
        if (!answer) return [400, { error: 'invalid-consent' }];
        if (!isActive()) return [403, { error: 'denied' }];
        const expected = action === 'confirm' ? 'setup-plan' : 'account-consent-required';
        if (busy || !sameProvider() || current.result.state !== expected ||
            current.deadline <= Date.now() || current.token !== answer.token) {
          return [409, { state: 'consent-unavailable' }];
        }
        const operation = current;
        delete operation.token;
        if (!answer.consent) {
          current = { provider, result: { state: 'declined' } };
          return [200, current.result];
        }
        busy = true;
        operation.result = { state: 'running', plan: operation.display };
        void (async () => {
          try {
            const result = action === 'confirm' ? await operation.service.setup(provider)
              : await operation.service.recommendAccountConsent(provider);
            operation.result = publicResult(result, provider, action);
            if (operation.result.state === 'account-consent-required') {
              operation.token = randomBytes(32).toString('base64url');
              operation.result.token = operation.token;
            }
          } catch {
            operation.result = unavailable;
          } finally {
            operation.result = { ...operation.result, plan: operation.display };
            busy = false;
          }
        })();
        return [202, { state: 'running', plan: operation.display }];
      });
    }
  }
  return routes;
}
