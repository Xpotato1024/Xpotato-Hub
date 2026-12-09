import assert from 'node:assert/strict';
import { EventEmitter, getEventListeners } from 'node:events';
import { join, parse } from 'node:path';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import { NativeProbeCleanupError, probeNativeAccount } from './provider-native-account-probes.mjs';

const windows = process.platform === 'win32';
const profile = windows ? 'C:\\Users\\fixture' : '/home/fixture';
const codexHome = join(profile, 'runner', 'codex');
const providerHome = windows ? 'USERPROFILE' : 'HOME';
const options = { codexHome, env: { [providerHome]: profile } };
const privateText = 'fixture@example.test synthetic-token';

function input(provider, overrides) {
  return { provider, executablePath: join(profile, 'bin', `${provider}${windows ? '.exe' : ''}`), ...overrides };
}

function fakeChild(t, complete) {
  const child = new EventEmitter();
  child.pid = 123;
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.kill = t.mock.fn();
  const spawnImpl = t.mock.fn(() => {
    if (complete) queueMicrotask(() => complete(child));
    return child;
  });
  return { child, spawnImpl };
}

function reply(t, { code = 0, stdout = '', stderr = '', exitSignal = null } = {}) {
  return fakeChild(t, (child) => {
    if (stdout.length) child.stdout.end(stdout);
    if (stderr.length) child.stderr.end(stderr);
    child.emit('close', code, exitSignal);
  });
}

async function checkCases(t, provider, cases) {
  for (const [label, expected, result] of cases) {
    const { spawnImpl } = reply(t, result);
    assert.equal(await probeNativeAccount(input(provider), { ...options, spawnImpl }), expected, label);
    assert.equal(spawnImpl.mock.callCount(), 1, label);
  }
}

test('runs only fixed native commands with the trusted profile and filtered environment', async (t) => {
  const env = {
    [windows ? 'userprofile' : 'HOME']: profile,
    ...(windows ? { sYsTeMrOoT: 'C:\\Windows' } : { XDG_CONFIG_HOME: join(profile, 'config') }),
    PATH: privateText, NODE_OPTIONS: privateText, HTTPS_PROXY: privateText, CODEX_HOME: privateText,
    CLAUDE_CONFIG_DIR: privateText, OPENAI_API_KEY: privateText, CODEX_ACCESS_TOKEN: privateText,
    CLAUDE_CODE_OAUTH_TOKEN: privateText, ANTHROPIC_API_KEY: privateText,
    GEMINI_API_KEY: privateText, GOOGLE_APPLICATION_CREDENTIALS: privateText, AGY_ADC_AUTH: 'true',
  };
  for (const [provider, args] of [
    ['codex', ['login', 'status']],
    ['google-antigravity', ['usage', '--json']],
    ['anthropic', ['auth', 'status']],
  ]) {
    const { spawnImpl } = reply(t);
    const request = input(provider, { args: ['login'], codexHome: privateText, env: { HOME: privateText } });
    assert.equal(await probeNativeAccount(request, { codexHome, env, spawnImpl }), 'unknown');
    assert.equal(spawnImpl.mock.callCount(), 1);
    assert.deepEqual(spawnImpl.mock.calls[0].arguments, [request.executablePath, args, {
      cwd: parse(request.executablePath).root,
      env: {
        LANG: 'C', LC_ALL: 'C', NO_COLOR: '1', [providerHome]: profile,
        ...(windows ? { SystemRoot: 'C:\\Windows' } : { XDG_CONFIG_HOME: join(profile, 'config') }),
        ...(provider === 'codex' ? { CODEX_HOME: codexHome } : {}),
      },
      shell: false,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    }]);
  }
});

test('unknown providers, unsafe paths, missing trusted profiles, and prior cancellation do not spawn', async (t) => {
  const spawnImpl = t.mock.fn();
  const invalid = [
    input('constructor'), input('claude'), input('codex', { executablePath: 'codex' }),
    input('codex', { executablePath: `${profile}\0` }),
    input('codex', { executablePath: parse(profile).root }),
    input('codex', { signal: AbortSignal.abort(new Error(privateText)) }),
  ];
  if (windows) invalid.push(input('codex', { executablePath: join(profile, 'codex.cmd') }));
  for (const request of invalid) {
    assert.equal(await probeNativeAccount(request, { ...options, spawnImpl }), 'unknown');
  }
  assert.equal(await probeNativeAccount(input('codex'), { ...options, spawnImpl, codexHome: undefined }), 'unknown');
  assert.equal(await probeNativeAccount(input('anthropic'), { ...options, spawnImpl, env: {} }), 'unknown');
  assert.equal(spawnImpl.mock.callCount(), 0);
});

test('Codex accepts only the exact ChatGPT marker with a successful exit', async (t) => {
  const marker = 'Logged in using ChatGPT';
  await checkCases(t, 'codex', [
    ['ChatGPT', 'account-verified', { stderr: `${marker}\r\n` }],
    ['signed out', 'auth-required', { code: 1, stderr: 'Not logged in\n' }],
    ['key', 'auth-rejected', { stderr: `API key configured - ${privateText}\n` }],
    ['Bedrock keys', 'auth-rejected', { stderr: 'Logged in using Amazon Bedrock AWS access keys\n' }],
    ['exit alone', 'unknown', {}],
    ['wrong stream', 'unknown', { stdout: marker }],
    ['unsuccessful exit', 'unknown', { code: 1, stderr: marker }],
    ['unexpected text', 'unknown', { stderr: `${marker}\n${privateText}` }],
    ['contradictory streams', 'unknown', { stderr: marker, stdout: privateText }],
    ['access token', 'unknown', { stderr: 'Logged in using access token\n' }],
    ['termination', 'unknown', { stderr: marker, exitSignal: 'SIGTERM' }],
    ['invalid UTF-8', 'unknown', { stderr: Buffer.concat([Buffer.from(marker), Buffer.from([0xff])]) }],
  ]);
});

test('Claude requires first-party subscription evidence and excludes key and token modes', async (t) => {
  t.mock.method(Date, 'now', () => Date.parse('2026-12-09T03:00:00.000Z'));
  const subscription = {
    loggedIn: true, authMethod: 'claude.ai', apiProvider: 'firstParty',
    subscriptionType: 'pro', email: 'fixture@example.test', orgName: privateText, token: privateText,
  };
  const json = (fields, other) => ({ stdout: JSON.stringify({ ...subscription, ...fields }), ...other });
  await checkCases(t, 'anthropic', [
    ...['pro', 'max', 'team', 'enterprise'].map((plan) => [plan, 'account-verified', json({ subscriptionType: plan })]),
    ['past expiry', 'unknown', json({ loginExpiresAt: '2026-12-09T02:59:59.999Z' })],
    ['expiry at the current time', 'unknown', json({ loginExpiresAt: '2026-12-09T03:00:00.000Z' })],
    ['future expiry', 'account-verified', json({ loginExpiresAt: '2026-12-09T03:00:00.001Z' })],
    ['future expiry with offset', 'account-verified', json({ loginExpiresAt: '2026-12-09T12:00:01+09:00' })],
    ['null expiry', 'account-verified', json({ loginExpiresAt: null })],
    ['expiry without a time zone', 'unknown', json({ loginExpiresAt: '2027-01-01T00:00:00' })],
    ['impossible expiry date', 'unknown', json({ loginExpiresAt: '2027-02-29T00:00:00.000Z' })],
    ['non-string expiry', 'unknown', json({ loginExpiresAt: 0 })],
    ['signed out', 'auth-required', {
      code: 1, stdout: JSON.stringify({ loggedIn: false, authMethod: 'none', apiProvider: 'firstParty' }),
    }],
    ...['api_key', 'api_key_helper', 'oauth_token', 'third_party'].map((method) =>
      [method, 'auth-rejected', json({ authMethod: method, loginExpiresAt: 0 })]),
    ['key takes precedence', 'unknown', json({ apiKeySource: 'ANTHROPIC_API_KEY' })],
    ['managed console key', 'unknown', json({ apiKeySource: '/login managed key', subscriptionType: null })],
    ['missing plan', 'unknown', json({ subscriptionType: undefined })],
    ['unknown plan', 'unknown', json({ subscriptionType: privateText })],
    ['unknown mode', 'unknown', json({ authMethod: privateText })],
    ['wrong API provider', 'unknown', json({ apiProvider: 'bedrock' })],
    ['Boolean required', 'unknown', json({ loggedIn: 'true' })],
    ['contradictory signed-out state', 'unknown', json({ authMethod: 'none', loggedIn: false }, { code: 1 })],
    ['permission failure', 'unknown', json({ error: privateText })],
    ['extra diagnostic', 'unknown', json({}, { stderr: privateText })],
    ['nonzero exit with subscription', 'unknown', json({}, { code: 1 })],
    ['malformed response', 'unknown', { stdout: privateText }],
    ['exit alone', 'unknown', {}],
  ]);
});

function quota() {
  return {
    status: 'fixture-quota-reply', num_turns: 0, usage: { total_tokens: 0 },
    command: { name: 'usage', data: { groups: [{
      name: 'Fixture group', description: privateText, buckets: [{
        id: 'fixture-limit', name: 'Fixture limit', window: 'fixture-interval',
        remaining_fraction: 0, reset_time: '2096-02-29T01:02:03.123Z',
      }],
    }] } },
  };
}

test('Antigravity requires the existing structured usage evidence, even for exhausted quota', async (t) => {
  const bad = [
    (result) => { result.command.data.groups[0].buckets = []; },
    (result) => { result.command.data.groups[0].buckets[0].reset_time = '2097-02-29T01:02:03Z'; },
    (result) => { result.command.data.groups[0].buckets[0].remaining_fraction = 1.01; },
    (result) => { result.command.data.error = privateText; },
    (result) => { result.command.name = 'different'; },
    (result) => { result.num_turns = 1; },
    (result) => { result.usage.total_tokens = 1; },
    (result) => { result.status = 'authentication_error'; },
  ];
  const stdout = JSON.stringify(quota());
  await checkCases(t, 'google-antigravity', [
    ['quota response', 'account-verified', { stdout }],
    ['at least one usable bucket', 'unknown', { stdout: '{"status":"success","quota":[]}' }],
    ['extra diagnostic', 'unknown', { stdout, stderr: privateText }],
    ['two responses', 'unknown', { stdout: `${stdout}\n${stdout}` }],
    ['local sign-in required', 'auth-required', {
      code: 1, stderr: 'Error: Please sign in to view account usage. Launch the CLI without arguments to sign in.\r\n',
    }],
    ['authentication required', 'auth-required', { code: 1, stdout: 'Authentication required.\n' }],
    ['API-key mode', 'unknown', { code: 1, stderr: 'agy usage is unavailable in Gemini API-key mode' }],
    ...bad.map((mutate, index) => {
      const result = quota();
      mutate(result);
      return [`malformed quota ${index + 1}`, 'unknown', { stdout: JSON.stringify(result) }];
    }),
  ]);
});

test('stops timed-out, aborted, oversized, or failing children and discards output', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const interrupted = [
    () => t.mock.timers.tick(10_000),
    (_child, controller) => controller.abort(new Error(privateText)),
    (child) => { child.stdout.write(Buffer.alloc(32_768)); child.stderr.write(Buffer.alloc(32_769)); },
    ...['child', 'stdout', 'stderr'].map((target) => (child) =>
      (target === 'child' ? child : child[target]).emit('error', new Error(privateText))),
  ];
  for (const interrupt of interrupted) {
    const controller = new AbortController();
    const { child, spawnImpl } = fakeChild(t);
    const pending = probeNativeAccount(input('codex', { signal: controller.signal }), { ...options, spawnImpl });
    child.stderr.write('Logged in using ChatGPT\n');
    let settled = false;
    void pending.then(() => { settled = true; });
    interrupt(child, controller);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(settled, false, 'kill request alone must leave the probe pending');
    assert.equal(child.kill.mock.callCount(), 1);
    assert.deepEqual(child.kill.mock.calls[0].arguments, ['SIGKILL']);
    assert.ok(child.stdout.destroyed && child.stderr.destroyed);
    child.emit('close', 0, null);
    assert.equal(await pending, 'unknown');
    assert.equal(getEventListeners(controller.signal, 'abort').length, 0);
    assert.equal(child.kill.mock.callCount(), 1);
  }
  const { child, spawnImpl } = fakeChild(t, child => child.emit('error', new Error(privateText)));
  child.pid = undefined;
  assert.equal(await probeNativeAccount(input('codex'), { ...options, spawnImpl }), 'unknown');
  assert.equal(child.kill.mock.callCount(), 0);
  assert.equal(await probeNativeAccount(input('codex'), {
    ...options, spawnImpl: () => { throw new Error(privateText); },
  }), 'unknown');
});

test('bounds cleanup and reports missing close even if kill returns success', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  for (const kill of [() => true, () => false, () => { throw new Error(privateText); }]) {
    const controller = new AbortController();
    const { child, spawnImpl } = fakeChild(t);
    child.kill = t.mock.fn(kill);
    const pending = probeNativeAccount(input('codex', { signal: controller.signal }), { ...options, spawnImpl });
    let settled = false;
    const failure = assert.rejects(pending, {
      constructor: NativeProbeCleanupError, message: 'Native status probe closure could not be confirmed',
    }).then(() => { settled = true; });
    controller.abort();
    child.emit('error', new Error(privateText));
    child.emit('exit', null, 'SIGKILL');
    t.mock.timers.tick(1_999);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(settled, false);
    t.mock.timers.tick(1);
    await failure;
    assert.equal(child.kill.mock.callCount(), 1);
    assert.equal(getEventListeners(controller.signal, 'abort').length, 0);
    child.emit('error', new Error(privateText));
    child.emit('close', null, 'SIGKILL');
  }
});
