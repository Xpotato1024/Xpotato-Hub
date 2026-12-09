import { createProviderBootstrap } from './provider-bootstrap.mjs';
import { PROVIDER_RELEASE_CATALOG } from './provider-release-catalog.mjs';
import { localPath } from './workspace-paths.mjs';

const RELEASES = new Map(PROVIDER_RELEASE_CATALOG.map((release) => [release.provider, release]));
const ACCOUNT_FLOW = Object.freeze({
  codex: 'codex-chatgpt-device-code',
  'google-antigravity': 'antigravity-cli-login',
  anthropic: 'claude-cli-login',
});
const IDENTITY_FIELDS = [
  'endpointId', 'runnerId', 'certificateFingerprint', 'executionIdentity', 'profileId',
  'installMode', 'userDataDirectory',
];

// All adapters are wired by the Runner. Resolve the live registered endpoint,
// certificate and OS user/profile along with that user's canonical data root.
// The synchronous grant evaluator checks current owner approval for every field
// of the supplied scope. It denies expired/revoked grants and registrations.
// findExistingCli returns a verified, compatible executable for this identity,
// including a previously installed managed version, or null when none exists.
// A failed check must not report absence.
// probeAccount uses the same identity and executable and returns only an
// account state from a read-only, non-interactive check.
// These states describe setup and account status for the UI and RC.
// Job authorization is evaluated independently.
export function createProviderSetupService({
  readRunnerIdentity, evaluateGrant, findExistingCli, probeAccount, fetchArtifact, verifySigner,
}, createBootstrap = createProviderBootstrap) {
  function readIdentity() {
    const current = readRunnerIdentity();
    const identity = Object.fromEntries(IDENTITY_FIELDS.map((field) => [field, current?.[field]]));
    if (identity.installMode !== 'user'
      || !Object.values(identity).every((value) => typeof value === 'string' && value.trim())
      || localPath(identity.userDataDirectory) !== identity.userDataDirectory) return null;
    return Object.freeze(identity);
  }

  function grantFailure(identity, release, requireAccountConsent) {
    let failure = 'setup-denied';
    try {
      const current = readIdentity();
      if (!current || !IDENTITY_FIELDS.every((field) => current[field] === identity[field])) return failure;
      const scope = {
        ...identity, provider: release.provider, version: release.version, digest: release.digest,
      };
      if (evaluateGrant(Object.freeze({ ...scope, operation: 'provider-setup' })) !== true) return failure;
      if (requireAccountConsent) {
        failure = 'account-consent-required';
        if (evaluateGrant(Object.freeze({ ...scope, operation: 'provider-account-consent' })) !== true) return failure;
      }
      return null;
    } catch {
      return failure;
    }
  }

  function plan(provider) {
    const release = RELEASES.get(provider);
    if (!release) return { state: 'unsupported-provider' };
    const { version, platform, arch, origin, size } = release;
    return { state: 'setup-plan', provider, version, platform, arch, origin, size, installMode: 'user' };
  }

  async function run(provider, recommendLogin) {
    const release = RELEASES.get(provider);
    if (!release) return { state: 'unsupported-provider' };

    const denied = { state: 'setup-denied', provider };
    let identity;
    try {
      identity = readIdentity();
    } catch {
      return denied;
    }
    if (!identity || grantFailure(identity, release, recommendLogin)) return denied;

    let executablePath;
    let cli = 'reused';
    try {
      executablePath = await findExistingCli({ provider, identity });
      if (grantFailure(identity, release, recommendLogin)) return denied;
      if (executablePath === null) {
        if (recommendLogin) return { state: 'cli-required', provider };
        const bootstrap = createBootstrap({
          catalog: PROVIDER_RELEASE_CATALOG, userDataDirectory: identity.userDataDirectory,
          fetchArtifact, verifySigner,
        });
        const approvedPlan = bootstrap.plan(provider, release.version);
        const installed = await bootstrap.install(approvedPlan);
        if (grantFailure(identity, release, recommendLogin)) return denied;
        if (installed.status !== 'installed' && installed.status !== 'reused') {
          return { state: 'cli-unavailable', provider };
        }
        cli = installed.status;
        executablePath = installed.executablePath;
      }
      if (localPath(executablePath) !== executablePath) return { state: 'cli-unavailable', provider };
    } catch {
      return { state: 'cli-unavailable', provider };
    }

    const consentRequired = { state: 'account-consent-required', provider, cli };
    function accountBlock() {
      const failure = grantFailure(identity, release, true);
      if (!failure) return null;
      return failure === 'setup-denied' || recommendLogin ? denied : consentRequired;
    }

    const beforeProbe = accountBlock();
    if (beforeProbe) return beforeProbe;

    let account;
    try {
      account = await probeAccount({ provider, identity, executablePath });
    } catch {
      account = 'unknown';
    }
    const afterProbe = accountBlock();
    if (afterProbe) return afterProbe;

    if (account === 'account-verified') return { state: 'account-verified', provider, cli };
    if (account === 'auth-rejected') return { state: 'account-denied', provider, cli };
    if (account !== 'auth-required') return { state: 'account-unknown', provider, cli };
    if (recommendLogin) return { state: 'official-account-flow', provider, cli, flow: ACCOUNT_FLOW[provider] };
    return consentRequired;
  }

  return Object.freeze({
    plan,
    setup: (provider) => run(provider, false),
    // Call only for a separate, explicit owner action. This only recommends the
    // vendor flow. The caller must authorize any later launch independently.
    recommendAccountConsent: (provider) => run(provider, true),
  });
}
