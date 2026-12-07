import { checkProvider as checkAntigravity } from '../local-runner/provider-account-antigravity.mjs';
import { checkProvider as checkClaude } from '../local-runner/provider-onboarding-claude.mjs';
import { checkProvider as checkGemini } from '../local-runner/provider-onboarding-gemini.mjs';
import { selectProviderAuth } from './provider-auth-policy.mjs';

const adapters = new Map([
  ['anthropic-api', { envName: 'HUB_CODEX_AUTH_CLAUDE_API_KEY', check: checkClaude }],
  ['gemini-api', { envName: 'HUB_CODEX_AUTH_GEMINI_API_KEY', check: checkGemini }],
]);

const apiStates = new Set(['setup-required', 'connected', 'auth-rejected', 'unavailable']);

function readEnv(env, name) {
  return Object.hasOwn(env, name) ? env[name] : undefined;
}

async function checkGoogleAccount(env, check) {
  try {
    const executablePath = readEnv(env, 'HUB_CODEX_AUTH_AGY_EXE');
    const expectedSha512 = readEnv(env, 'HUB_CODEX_AUTH_AGY_SHA512');
    if (!executablePath || !expectedSha512) return { state: 'setup-required', checked: false };

    const { state } = await check({ executablePath, expectedSha512 });
    switch (state) {
      case 'auth-required':
      case 'account-verified':
      case 'account-response-unverified':
        return { state, checked: true };
      case 'setup-required':
      case 'invalid-executable':
        return { state: 'setup-required', checked: false };
      default:
        return { state: 'unavailable', checked: false };
    }
  } catch {
    return { state: 'unavailable', checked: false };
  }
}

// Call the returned function only after the preview's owner, session, and POST guards.
export function createProviderCheck({ env = {}, fetchImpl, antigravityCheck = checkAntigravity } = {}) {
  return async function checkProvider(name, requestedMode) {
    const selection = selectProviderAuth(name, requestedMode);
    if (!selection) return undefined;
    if (selection.method === 'google-antigravity') {
      return { ...selection, ...await checkGoogleAccount(env, antigravityCheck) };
    }
    // Claude sign-in is external. Codex uses the separate App Server lifecycle.
    if (selection.mode === 'account') {
      return { ...selection, state: 'unavailable', checked: false };
    }
    const adapter = adapters.get(selection.method);
    if (!adapter) return undefined;

    try {
      const value = readEnv(env, adapter.envName);
      const apiKey = typeof value === 'string' ? value.trim() : '';
      if (!apiKey) return { ...selection, state: 'setup-required' };

      const { state } = await adapter.check({ apiKey, fetchImpl });
      return { ...selection, state: apiStates.has(state) ? state : 'unavailable' };
    } catch {
      return { ...selection, state: 'unavailable' };
    }
  };
}
