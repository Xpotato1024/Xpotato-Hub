import assert from 'node:assert/strict';
import test from 'node:test';
import { selectProviderAuth } from './provider-auth-policy.mjs';

test('account-capable providers default to accounts and DeepSeek defaults to its API', () => {
  assert.deepEqual(selectProviderAuth('codex'), { mode: 'account', method: 'codex' });
  assert.deepEqual(selectProviderAuth('gemini'), { mode: 'account', method: 'google-antigravity' });
  assert.deepEqual(selectProviderAuth('claude'), { mode: 'account', method: 'anthropic' });
  assert.deepEqual(selectProviderAuth('deepseek'), { mode: 'api', method: 'deepseek-api' });
});

test('explicit choices resolve only supported modes', () => {
  assert.deepEqual(selectProviderAuth('codex', 'account'), selectProviderAuth('codex'));
  assert.deepEqual(selectProviderAuth('gemini', 'account'), selectProviderAuth('gemini'));
  assert.deepEqual(selectProviderAuth('claude', 'account'), selectProviderAuth('claude'));
  assert.deepEqual(selectProviderAuth('gemini', 'api'), { mode: 'api', method: 'gemini-api' });
  assert.deepEqual(selectProviderAuth('claude', 'api'), { mode: 'api', method: 'anthropic-api' });
  assert.deepEqual(selectProviderAuth('deepseek', 'api'), selectProviderAuth('deepseek'));
  assert.deepEqual(selectProviderAuth('codex', 'api'), { mode: 'api', method: 'openai-api' });
  assert.equal(selectProviderAuth('deepseek', 'account'), undefined);
  assert.equal(selectProviderAuth('unknown', 'api'), undefined);
  for (const mode of ['auto', 'API', '', null, ['api'], '__proto__', 'constructor']) {
    assert.equal(selectProviderAuth('gemini', mode), undefined);
  }
});
