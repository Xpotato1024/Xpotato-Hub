import assert from 'node:assert/strict';
import test from 'node:test';
import { createExistingProviderReadiness } from './existing-provider-readiness.mjs';

const chatgpt = { exitCode: 0, stdout: '', stderr: 'Logged in using ChatGPT\n' };
const codexSignedOut = { exitCode: 1, stdout: '', stderr: 'Not logged in\n' };
const claudeStatus = (exitCode, loggedIn, authMethod, account = {}) => ({
  exitCode,
  stdout: JSON.stringify({ loggedIn, authMethod, ...account }),
  stderr: '',
});
const claudeSignedIn = claudeStatus(0, true, 'claude.ai');
const probe = (provider, result) =>
  createExistingProviderReadiness({ enabled: true, launchStatus: () => result })(provider);

test('does not launch unless explicitly enabled with a launcher and a supported provider', async () => {
  const launchStatus = test.mock.fn();
  for (const options of [{ launchStatus }, { enabled: false, launchStatus },
    { enabled: 'true', launchStatus }, { enabled: 1, launchStatus }, { enabled: true }]) {
    assert.equal(await createExistingProviderReadiness(options)('codex'), 'unknown');
  }
  const check = createExistingProviderReadiness({ enabled: true, launchStatus });
  for (const provider of ['gemini', 'agy', 'Claude', 'codex logout', '__proto__', 'constructor', undefined]) {
    assert.equal(await check(provider), 'unknown');
  }
  assert.equal(launchStatus.mock.callCount(), 0);
});

test('passes only the fixed, immutable status request and capture bounds', async () => {
  const launchStatus = test.mock.fn(() => chatgpt);
  const check = createExistingProviderReadiness({ enabled: true, launchStatus });
  await check('codex', { args: ['logout'], env: { SYNTHETIC_KEY: 'fixture' } });
  await check('claude');
  assert.equal(launchStatus.mock.callCount(), 2);
  for (const [index, provider, args] of [
    [0, 'codex', ['login', 'status']],
    [1, 'claude', ['auth', 'status']],
  ]) {
    const [request] = launchStatus.mock.calls[index].arguments;
    assert.deepEqual(request, { provider, args, signal: request.signal, timeoutMs: 3000, maxOutputBytes: 8192 });
    assert.ok(request.signal instanceof AbortSignal);
    assert.equal(request.signal.aborted, false);
    assert.ok(Object.isFrozen(request));
    assert.ok(Object.isFrozen(request.args));
  }
});

test('classifies only exact Codex messages on stderr with the corresponding exit code', async () => {
  assert.equal(await probe('codex', chatgpt), 'signed-in');
  assert.equal(await probe('codex', { ...chatgpt, stderr: 'Logged in using ChatGPT\r\n' }), 'signed-in');
  assert.equal(await probe('codex', codexSignedOut), 'signed-out');
  for (const result of [
    { ...chatgpt, exitCode: 1 },
    { ...codexSignedOut, exitCode: 0 },
    { ...chatgpt, exitCode: 2 },
    { ...chatgpt, exitCode: '0' },
    { ...chatgpt, stdout: chatgpt.stderr, stderr: '' },
    { ...codexSignedOut, stdout: codexSignedOut.stderr, stderr: '' },
    { ...chatgpt, stdout: '\n' },
    ...['API key configured - synthetic-key', 'Logged in using access token',
      'Logged in using workload identity', ' Logged in using ChatGPT', 'Logged in using ChatGPT\n\n',
      'Logged in using ChatGPT\naccount: synthetic', 'logged in using ChatGPT'].map((stderr) => ({ ...chatgpt, stderr })),
    { ...codexSignedOut, stderr: 'Error checking login status: synthetic-error' },
  ]) {
    assert.equal(await probe('codex', result), 'unknown');
  }
});

test('requires exact Claude login state, auth method, exit code and output channel', async () => {
  assert.equal(await probe('claude', claudeSignedIn), 'signed-in');
  assert.equal(await probe('claude', claudeStatus(1, false, 'none')), 'signed-out');
  for (const result of [
    claudeStatus(1, true, 'claude.ai'),
    claudeStatus(0, false, 'none'),
    claudeStatus(0, true, 'none'),
    claudeStatus(1, false, 'claude.ai'),
    claudeStatus(0, 'true', 'claude.ai'),
    claudeStatus(1, 0, 'none'),
    claudeStatus(0, true, 'Claude.ai'),
    ...['oauth_token', 'api_key', 'api_key_helper', 'third_party', 'new-method'].map(
      (method) => claudeStatus(0, true, method)),
    { ...claudeSignedIn, stdout: '', stderr: claudeSignedIn.stdout },
    { ...claudeSignedIn, stderr: 'synthetic warning' },
  ]) {
    assert.equal(await probe('claude', result), 'unknown');
  }
});

test('rejects malformed or ambiguous Claude payloads', async () => {
  for (const stdout of [
    '', 'null', 'true', '[]', '{"loggedIn":true}', '{"authMethod":"claude.ai"}',
    '{"loggedIn":true,"authMethod":',
    '{"loggedIn":true,"authMethod":"claude.ai"} extra',
    '{"loggedIn":false,"logged\\u0049n":true,"authMethod":"claude.ai"}',
    '{"loggedIn":true,"authMethod":"api_key","authMethod":"claude.ai"}',
  ]) {
    assert.equal(await probe('claude', { ...claudeSignedIn, stdout }), 'unknown');
  }
  assert.equal(await probe('claude', claudeStatus(0, true, 'claude.ai', {
    nested: [{ loggedIn: false, authMethod: 'api_key', text: 'object } and "loggedIn": false' }],
  })), 'signed-in');
});

test('returns only coarse states and logs none of the synthetic output or errors', async (t) => {
  const loggers = ['log', 'info', 'warn', 'error', 'debug'].map((method) => t.mock.method(console, method, () => {}));
  const account = { email: 'fixture@example.invalid', orgId: 'synthetic-org', configDirectory: 'synthetic-path' };
  const launchers = [
    () => claudeStatus(0, true, 'claude.ai', account),
    () => ({ ...claudeSignedIn, stdout: JSON.stringify(account) }),
    () => { throw new Error('synthetic-key'); },
    async () => { throw new Error('synthetic-token'); },
  ];
  const statuses = [];
  for (const launchStatus of launchers) {
    statuses.push(await createExistingProviderReadiness({ enabled: true, launchStatus })('claude'));
  }
  assert.deepEqual(statuses, ['signed-in', 'unknown', 'unknown', 'unknown']);
  assert.ok(loggers.every((logger) => logger.mock.callCount() === 0));
});

test('rejects incomplete, truncated, abnormal and oversized captures', async () => {
  const stdout = claudeSignedIn.stdout.padEnd(8192, ' ');
  assert.equal(await probe('claude', { ...claudeSignedIn, stdout }), 'signed-in');
  for (const result of [
    null,
    { exitCode: 0, stdout },
    { ...claudeSignedIn, exitCode: null, signal: 'SIGTERM' },
    { ...claudeSignedIn, timedOut: true },
    { ...claudeSignedIn, truncated: true },
    { ...claudeSignedIn, stdout: stdout + ' ' },
    claudeStatus(0, true, 'claude.ai', { account: '界'.repeat(3000) }),
  ]) {
    assert.equal(await probe('claude', result), 'unknown');
  }
});

test('returns unknown at the deadline and aborts a pending launch', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let launchSignal;
  let finishLaunch;
  const check = createExistingProviderReadiness({
    enabled: true,
    launchStatus: ({ signal }) => {
      launchSignal = signal;
      return new Promise((resolve) => { finishLaunch = resolve; });
    },
  });
  const pending = check('codex');
  assert.equal(launchSignal.aborted, false);
  t.mock.timers.tick(3000);
  assert.equal(await pending, 'unknown');
  assert.equal(launchSignal.aborted, true);
  finishLaunch(chatgpt);
});
