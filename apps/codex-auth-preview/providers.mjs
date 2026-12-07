import { checkProvider as checkClaude } from '../local-runner/provider-onboarding-claude.mjs';
import { checkProvider as checkGemini } from '../local-runner/provider-onboarding-gemini.mjs';

const adapters = new Map([
  ['claude', { envName: 'HUB_CODEX_AUTH_CLAUDE_API_KEY', check: checkClaude }],
  ['gemini', { envName: 'HUB_CODEX_AUTH_GEMINI_API_KEY', check: checkGemini }],
]);

const states = new Set(['setup-required', 'connected', 'auth-rejected', 'unavailable']);

// Call the returned function only after the preview's owner, session, and POST guards.
export function createProviderCheck({ env = {}, fetchImpl } = {}) {
  return async function checkProvider(name) {
    const adapter = adapters.get(name);
    if (!adapter) return undefined;

    try {
      const value = Object.hasOwn(env, adapter.envName) ? env[adapter.envName] : undefined;
      const apiKey = typeof value === 'string' ? value.trim() : '';
      if (!apiKey) return { state: 'setup-required' };

      const { state } = await adapter.check({ apiKey, fetchImpl });
      return { state: states.has(state) ? state : 'unavailable' };
    } catch {
      return { state: 'unavailable' };
    }
  };
}
