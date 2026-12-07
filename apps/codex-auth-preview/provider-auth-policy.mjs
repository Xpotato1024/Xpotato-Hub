const policies = new Map([
  ['codex', { defaultMode: 'account', methods: { account: 'codex', api: 'openai-api' } }],
  ['gemini', { defaultMode: 'account', methods: { account: 'google-antigravity', api: 'gemini-api' } }],
  ['claude', { defaultMode: 'account', methods: { account: 'anthropic', api: 'anthropic-api' } }],
  ['deepseek', { defaultMode: 'api', methods: { api: 'deepseek-api' } }],
]);

// Resolve intent before looking up any adapter or credential configuration.
export function selectProviderAuth(provider, requestedMode) {
  const policy = policies.get(provider);
  if (!policy) return undefined;
  const mode = requestedMode === undefined ? policy.defaultMode : requestedMode;
  if (typeof mode !== 'string' || !Object.hasOwn(policy.methods, mode)) return undefined;
  return { mode, method: policy.methods[mode] };
}
