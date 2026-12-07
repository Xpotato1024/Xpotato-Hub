import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { EventEmitter, once } from 'node:events';
import { parse } from 'node:path';
import { PassThrough, Readable } from 'node:stream';
import test from 'node:test';
import { checkProvider } from './provider-account-antigravity.mjs';

const windows = process.platform === 'win32';
const executablePath = windows ? 'C:\\fixture\\agy.exe' : '/fixture/agy';
const binary = Buffer.from('fake official executable');
const expectedSha512 = createHash('sha512').update(binary).digest('hex');
const configured = { executablePath, expectedSha512 };
const privateText = 'account@example.test quota=43 private diagnostics';
const regularFile = {
  isFile: () => true, mode: 0o100755n, dev: 1n, ino: 7n,
  size: BigInt(binary.length), mtimeNs: 1n, ctimeNs: 1n,
};

function fakeFiles(t) {
  const file = {
    stat: t.mock.fn(async () => regularFile),
    createReadStream: t.mock.fn(() => Readable.from([binary])),
    close: t.mock.fn(async () => {}),
  };
  return {
    file,
    files: {
      lstat: t.mock.fn(async () => regularFile),
      realpath: t.mock.fn(async () => executablePath),
      open: t.mock.fn(async () => file),
    },
  };
}

function fakeChild(t, complete) {
  const child = new EventEmitter();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.kill = t.mock.fn();
  const started = once(child, 'started');
  const spawnImpl = t.mock.fn(() => {
    child.emit('started');
    if (complete) queueMicrotask(() => complete(child));
    return child;
  });
  return { child, spawnImpl, started };
}

test('requires an absolute executable path and a full configured SHA-512', async (t) => {
  const { files } = fakeFiles(t);
  const spawnImpl = t.mock.fn();
  for (const config of [{}, { executablePath }, { expectedSha512 }, { ...configured, expectedSha512: '' }]) {
    assert.deepEqual(await checkProvider(config, { files, spawnImpl }), { state: 'setup-required' });
  }
  const invalid = [
    { ...configured, executablePath: 'agy' },
    { ...configured, executablePath: `${executablePath}\0` },
    { ...configured, expectedSha512: 'bad' },
    { ...configured, expectedSha512: `${expectedSha512}\n` },
  ];
  if (windows) {
    invalid.push({ ...configured, executablePath: 'C:\\fixture\\agy.cmd' });
    invalid.push({ ...configured, executablePath: '\\\\host\\share\\agy.exe' });
  }
  for (const config of invalid) {
    assert.deepEqual(await checkProvider(config, { files, spawnImpl }), { state: 'invalid-executable' });
  }
  assert.equal(files.lstat.mock.callCount(), 0);
  assert.equal(spawnImpl.mock.callCount(), 0);
});

test('rejects a missing, aliased, changed, or mismatched executable before launch', async (t) => {
  const spawnImpl = t.mock.fn();
  const missing = fakeFiles(t);
  missing.files.lstat = async () => { throw Object.assign(new Error(privateText), { code: 'ENOENT' }); };
  const nonFile = fakeFiles(t);
  nonFile.files.lstat = async () => ({ ...regularFile, isFile: () => false });
  const aliased = fakeFiles(t);
  aliased.files.realpath = async () => `${executablePath}-target`;
  const changed = fakeFiles(t);
  changed.files.lstat.mock.mockImplementationOnce(async () => ({ ...regularFile, ino: 8n }), 1);
  const different = fakeFiles(t);
  different.file.createReadStream = () => Readable.from([Buffer.from('different executable')]);
  for (const { files } of [missing, nonFile, aliased, changed, different]) {
    assert.deepEqual(await checkProvider(configured, { files, spawnImpl }), { state: 'invalid-executable' });
  }
  assert.equal(spawnImpl.mock.callCount(), 0);
  assert.equal(aliased.files.open.mock.callCount(), 0);
  assert.equal(changed.file.close.mock.callCount(), 1);
  assert.equal(different.file.close.mock.callCount(), 1);
});

test('runs only the verified usage command in a credential-filtered environment', async (t) => {
  const { file, files } = fakeFiles(t);
  const { spawnImpl } = fakeChild(t, (child) => {
    child.stdout.write(JSON.stringify({ quota: [43], account: privateText }));
    child.emit('close', 0, null);
  });
  const env = {
    sYsTeMrOoT: 'C:\\Windows', USERPROFILE: 'C:\\Users\\fixture', HOME: '/home/fixture',
    PATH: privateText, GEMINI_API_KEY: privateText, gemini_api_key: privateText,
    GOOGLE_API_KEY: privateText, AGY_ADC_AUTH: 'true', GOOGLE_APPLICATION_CREDENTIALS: privateText,
    GOOGLE_CLOUD_QUOTA_PROJECT: privateText, GOOGLE_CLOUD_LOCATION: privateText,
    ANTHROPIC_API_KEY: privateText, OPENAI_API_KEY: privateText, AWS_SESSION_TOKEN: privateText,
    NODE_OPTIONS: privateText, HTTPS_PROXY: privateText,
  };
  assert.deepEqual(await checkProvider({ ...configured, expectedSha512: expectedSha512.toUpperCase() }, {
    files, spawnImpl, env,
  }), { state: 'account-response-unverified' });
  assert.equal(file.close.mock.callCount(), 1);
  assert.equal(spawnImpl.mock.callCount(), 1);
  assert.deepEqual(spawnImpl.mock.calls[0].arguments, [executablePath, ['usage', '--json'], {
    cwd: parse(executablePath).root,
    env: {
      LANG: 'C', LC_ALL: 'C', NO_COLOR: '1',
      ...(windows ? { SystemRoot: 'C:\\Windows', USERPROFILE: 'C:\\Users\\fixture' } : { HOME: '/home/fixture' }),
    },
    shell: false,
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  }]);
});

test('separates an unambiguous authentication error from ambiguous and failed responses', async (t) => {
  const signInForUsage = 'Error: Please sign in to view account usage. Launch the CLI without arguments to sign in.';
  const cases = [
    [1, null, '', 'Error: Authentication required.', 'auth-required'],
    [1, null, 'Authentication required', '', 'auth-required'],
    [1, null, '', signInForUsage, 'auth-required'],
    [1, null, '', `${signInForUsage}\r\n`, 'auth-required'],
    [1, null, signInForUsage, '', 'unavailable'],
    [1, null, ' ', signInForUsage, 'unavailable'],
    [1, null, '', ` ${signInForUsage}`, 'unavailable'],
    [1, null, '', signInForUsage.toLowerCase(), 'unavailable'],
    [1, null, '', `${signInForUsage}\n${privateText}`, 'unavailable'],
    [2, null, '', signInForUsage, 'unavailable'],
    [1, null, privateText, 'Authentication required', 'unavailable'],
    [1, null, '', `Authentication required\n${privateText}`, 'unavailable'],
    [1, null, '', 'GEMINI_API_KEY is not set', 'unavailable'],
    [1, null, '', 'agy usage is unavailable in Gemini API-key mode', 'unavailable'],
    [2, null, '', 'Authentication required', 'unavailable'],
    [null, 'SIGTERM', '', privateText, 'unavailable'],
    [0, null, '', '', 'account-response-unverified'],
    [0, null, privateText, '', 'account-response-unverified'],
    [0, null, '{"status":"success","quota":[43]}', '', 'account-response-unverified'],
  ];
  for (const [code, signal, stdout, stderr, state] of cases) {
    const { files } = fakeFiles(t);
    const { spawnImpl } = fakeChild(t, (child) => {
      child.stdout.write(stdout);
      child.stderr.write(stderr);
      child.emit('close', code, signal);
    });
    assert.deepEqual(await checkProvider(configured, { files, spawnImpl }), { state });
    assert.equal(spawnImpl.mock.callCount(), 1);
  }
});

function quotaResponse() {
  return {
    status: 'fixture-quota-reply',
    num_turns: 0,
    usage: { total_tokens: 0 },
    command: {
      name: 'usage',
      data: { groups: [{
        name: 'Fixture group', description: 'Synthetic quota group', buckets: [{
          id: 'fixture-limit', name: 'Fixture limit', window: 'fixture-interval',
          remaining_fraction: 0.25, reset_time: '2096-02-29T01:02:03.123Z',
        }],
      }] },
    },
  };
}

function checkOutput(t, stdout, stderr = '') {
  const { files } = fakeFiles(t);
  const { spawnImpl } = fakeChild(t, (child) => {
    child.stdout.write(stdout);
    child.stderr.write(stderr);
    child.emit('close', 0, null);
  });
  return checkProvider(configured, { files, spawnImpl, env: {} });
}

test('verifies only the account state for a single structured quota reply with no model activity', async (t) => {
  for (const fraction of [0, 0.25, 1]) {
    const response = quotaResponse();
    const { groups } = response.command.data;
    groups[0].buckets[0].remaining_fraction = fraction;
    groups.unshift({ name: 'Empty fixture group', description: '', buckets: [] });
    const stdout = `${JSON.stringify(response, null, 2)}\r\n`;
    assert.deepEqual(await checkOutput(t, stdout), { state: 'account-verified' });
  }
});

test('keeps zero-exit replies unverified when the quota shape, counters, or diagnostics are ambiguous', async (t) => {
  const changes = [
    ['missing status', (reply) => { delete reply.status; }],
    ['blank status', (reply) => { reply.status = ' '; }],
    ['non-string status', (reply) => { reply.status = 1; }],
    ['error status', (reply) => { reply.status = 'authentication_error'; }],
    ['explicit error', (reply) => { reply.error = privateText; }],
    ['error flag', (reply) => { reply.is_error = true; }],
    ['nonzero turns', (reply) => { reply.num_turns = 1; }],
    ['string turns', (reply) => { reply.num_turns = '0'; }],
    ['nonzero tokens', (reply) => { reply.usage.total_tokens = 1; }],
    ['missing token count', (reply) => { delete reply.usage.total_tokens; }],
    ['wrong command', (reply) => { reply.command.name = 'Usage'; }],
    ['command failure', (reply) => { reply.command.data.error = privateText; }],
    ['groups object', (reply) => { reply.command.data.groups = {}; }],
    ['empty groups', (reply, groups) => { groups.length = 0; }],
    ['empty buckets', (reply, groups) => { groups[0].buckets = []; }],
    ['wrong group description type', (reply, groups) => { groups[0].description = null; }],
    ['non-record group mixed with valid quota', (reply, groups) => { groups.push([]); }],
    ['non-record bucket mixed with valid quota', (reply, groups) => { groups[0].buckets.push(null); }],
    ['blank identity', (reply, groups, bucket) => { bucket.id = ' '; }],
    ['wrong window type', (reply, groups, bucket) => { bucket.window = 1; }],
    ['string fraction', (reply, groups, bucket) => { bucket.remaining_fraction = '0.5'; }],
    ['negative fraction', (reply, groups, bucket) => { bucket.remaining_fraction = -0.1; }],
    ['fraction above one', (reply, groups, bucket) => { bucket.remaining_fraction = 1.1; }],
    ['non-ISO reset time', (reply, groups, bucket) => { bucket.reset_time = '29 Feb 2096'; }],
    ['impossible reset date', (reply, groups, bucket) => { bucket.reset_time = '2097-02-29T01:02:03Z'; }],
  ];
  const unverified = { state: 'account-response-unverified' };
  for (const [label, change] of changes) {
    const reply = quotaResponse();
    const { groups } = reply.command.data;
    change(reply, groups, groups[0].buckets[0]);
    assert.deepEqual(await checkOutput(t, JSON.stringify(reply)), unverified, label);
  }
  const valid = JSON.stringify(quotaResponse());
  for (const [label, stdout, stderr] of [
    ['multiple records', `${valid}\n${valid}`],
    ['array envelope', `[${valid}]`],
    ['extra stdout', `${valid}\nfixture diagnostic`],
    ['stderr diagnostic', valid, 'fixture diagnostic'],
    ['non-finite number', valid.replace(':0.25', ':1e400')],
    ['invalid UTF-8 inside JSON', Buffer.concat([
      Buffer.from(valid.slice(0, -1) + ',"fixture":"'), Buffer.from([0xff]), Buffer.from('"}'),
    ])],
  ]) {
    assert.deepEqual(await checkOutput(t, stdout, stderr), unverified, label);
  }
});

test('sanitizes synchronous launch errors and child or stream errors', async (t) => {
  const { files } = fakeFiles(t);
  assert.deepEqual(await checkProvider(configured, {
    files, spawnImpl: () => { throw new Error(privateText); },
  }), { state: 'unavailable' });
  for (const emitter of ['child', 'stdout', 'stderr']) {
    const { child, spawnImpl } = fakeChild(t, (child) => {
      (emitter === 'child' ? child : child[emitter]).emit('error', new Error(privateText));
    });
    assert.deepEqual(await checkProvider(configured, { files, spawnImpl }), { state: 'unavailable' });
    assert.equal(child.kill.mock.callCount(), 1);
  }
});

test('stops the child at the combined output limit or deadline without waiting for close', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  for (const overflow of [true, false]) {
    const { files } = fakeFiles(t);
    const { child, spawnImpl, started } = fakeChild(t);
    const pending = checkProvider(configured, { files, spawnImpl });
    await started;
    if (overflow) {
      child.stdout.write(Buffer.alloc(32_768));
      child.stderr.write(Buffer.alloc(32_769));
    } else {
      t.mock.timers.tick(10_000);
    }
    assert.deepEqual(await pending, { state: 'unavailable' });
    assert.deepEqual(child.kill.mock.calls.map((call) => call.arguments), [['SIGKILL']]);
    assert.equal(child.stdout.destroyed, true);
    assert.equal(child.stderr.destroyed, true);
    child.emit('error', new Error(privateText));
    child.emit('close', 0, null);
    assert.equal(child.kill.mock.callCount(), 1);
  }
});

test('does not start a child when executable verification exceeds the deadline', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { files } = fakeFiles(t);
  let finishStat;
  files.lstat = () => new Promise((resolve) => { finishStat = resolve; });
  const spawnImpl = t.mock.fn();
  const pending = checkProvider(configured, { files, spawnImpl });
  t.mock.timers.tick(10_000);
  assert.deepEqual(await pending, { state: 'unavailable' });
  finishStat(regularFile);
  await new Promise(setImmediate);
  assert.equal(files.open.mock.callCount(), 0);
  assert.equal(spawnImpl.mock.callCount(), 0);
});
