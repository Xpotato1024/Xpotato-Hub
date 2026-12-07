import assert from 'node:assert/strict';
import test from 'node:test';
import { createWindowsExecutionReader } from './provider-windows-execution.mjs';

const windowsDirectory = 'D:\\Windows';
const expectedExecution = Object.freeze({
  executionIdentity: 'S-1-5-21-100-200-300-1001',
  profileId: 'fixture-profile',
  installMode: 'user',
  userDataDirectory: "D:\\Users\\Fixture\\Hub & 'data'",
});

function fixture() {
  const state = {
    launches: [],
    statReads: 0,
    result: { status: 0, signal: null, stdout: Buffer.from(expectedExecution.executionIdentity), stderr: Buffer.alloc(0) },
    directory: { isDirectory: () => true, dev: 5n, ino: 11n },
    canonicalPath: expectedExecution.userDataDirectory,
  };
  const settings = { windowsDirectory, expectedExecution: { ...expectedExecution } };
  const dependencies = {
    platform: 'win32',
    arch: 'x64',
    run(...args) {
      state.launches.push(args);
      if (state.result instanceof Error) throw state.result;
      return state.result;
    },
    stat(path, options) {
      assert.equal(path, expectedExecution.userDataDirectory);
      assert.deepEqual(options, { bigint: true });
      state.statReads++;
      if (state.directory instanceof Error) throw state.directory;
      return state.directory;
    },
    realpath(path) {
      assert.equal(path, expectedExecution.userDataDirectory);
      return state.canonicalPath;
    },
  };
  return { settings, state, dependencies };
}

test('uses a fixed Windows system runtime and returns the pinned local tuple on each successful read', () => {
  const { settings, state, dependencies } = fixture();
  const read = createWindowsExecutionReader(settings, dependencies);
  settings.expectedExecution.profileId = 'changed-after-launch';
  const identity = read({ executionIdentity: 'browser-input', profileId: 'browser-profile' });
  assert.deepEqual(identity, expectedExecution);
  assert.ok(Object.isFrozen(identity));
  assert.equal(state.launches.length, 2);
  assert.equal(state.statReads, 2);
  for (const [executable, args, options] of state.launches) {
    assert.equal(executable, 'D:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe');
    assert.deepEqual(args.slice(0, -1), ['-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand']);
    const script = Buffer.from(args.at(-1), 'base64').toString('utf16le');
    assert.match(script, /WindowsIdentity\]::GetCurrent\(\)/u);
    assert.match(script, /\$identity\.User\.Value/u);
    assert.match(script, /GetAttributes\(\$path\)/u);
    assert.match(script, /DriveType -ne 'Fixed'/u);
    assert.match(script, /FileAttributes\]::ReparsePoint/u);
    assert.match(script, /FileAttributes\]::Directory/u);
    assert.ok(!script.includes(expectedExecution.userDataDirectory));
    assert.deepEqual(options, {
      cwd: 'D:\\Windows\\System32',
      env: {
        SystemRoot: windowsDirectory,
        HUB_RUNNER_EXPECTED_SID: expectedExecution.executionIdentity,
        HUB_RUNNER_USER_DATA_DIRECTORY: expectedExecution.userDataDirectory,
      },
      shell: false,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 5000,
      maxBuffer: 4096,
    });
  }
});

test('disables unsupported runtimes and invalid local settings before attempting any reads', () => {
  const { settings, state, dependencies } = fixture();
  for (const [platform, arch] of [['linux', 'x64'], ['win32', 'ia32'], ['win32', 'arm64']]) {
    assert.equal(createWindowsExecutionReader(settings, { ...dependencies, platform, arch })(), null);
  }
  for (const invalid of [
    { executionIdentity: 'display-user' },
    { executionIdentity: 'S-1-5-01' },
    { executionIdentity: 'S-1-5-4294967296' },
    { executionIdentity: 'S-1-5-1\n' },
    { executionIdentity: 'S-1-5' + '-1'.repeat(16) },
    { profileId: 'other/profile' },
    { profileId: 'fixture-profile\n' },
    { installMode: 'machine' },
    ...[
      'D:', 'D:\\', 'D:relative', '\\drive-relative', 'D:/Users/Fixture',
      'D:\\Users\\..\\Fixture', 'D:\\Users\\.\\Fixture', 'D:\\Users\\\\Fixture',
      'D:\\Users\\Fixture\\', 'D:\\Users\\Fixture.', 'D:\\Users \\Fixture',
      'D:\\Users\\Fixture:stream', 'D:\\Users\\NUL .txt', 'D:\\Users\\LPT²',
      '\\\\server\\share\\data', '\\\\?\\D:\\data',
    ].map(userDataDirectory => ({ userDataDirectory })),
  ]) {
    const expected = { ...expectedExecution, ...invalid };
    assert.equal(createWindowsExecutionReader({ ...settings, expectedExecution: expected }, dependencies)(), null,
      JSON.stringify(invalid));
  }
  for (const invalid of [undefined, '%SystemRoot%', 'Windows', '\\\\host\\share', 'D:\\Windows\\..\\bad']) {
    assert.equal(createWindowsExecutionReader({ ...settings, windowsDirectory: invalid }, dependencies)(), null);
  }
  assert.equal(state.launches.length, 0);
  assert.equal(state.statReads, 0);
});

test('rejects a changed SID, unexpected output and any process failure on subsequent reads', () => {
  const { settings, state, dependencies } = fixture();
  const read = createWindowsExecutionReader(settings, dependencies);
  const success = state.result;
  for (const invalid of [
    { stdout: Buffer.from('S-1-5-21-100-200-300-1002') },
    { stdout: Buffer.from(expectedExecution.executionIdentity + '\n') },
    { stdout: Buffer.from(expectedExecution.executionIdentity + '\0') },
    { stdout: expectedExecution.executionIdentity },
    { status: 1 },
    { signal: 'SIGTERM' },
    { stderr: Buffer.from('warning') },
    { error: Object.assign(new Error(), { code: 'ETIMEDOUT' }) },
    { error: Object.assign(new Error(), { code: 'ENOBUFS' }) },
    { error: Object.assign(new Error(), { code: 'ENOENT' }) },
  ]) {
    state.result = { ...success, ...invalid };
    assert.equal(read(), null);
  }
  state.result = new Error('spawn failed');
  assert.equal(read(), null);
  assert.equal(state.statReads, 1);
  state.result = success;
  assert.deepEqual(read(), expectedExecution);
});

test('rejects a missing, aliased or replaced data directory', () => {
  const { settings, state, dependencies } = fixture();
  const read = createWindowsExecutionReader(settings, dependencies);
  const directory = state.directory;
  for (const invalid of [
    { ...directory, ino: 0n },
    { ...directory, ino: 22n },
    { ...directory, dev: 7n },
    { ...directory, isDirectory: () => false },
    new Error('unavailable'),
  ]) {
    state.directory = invalid;
    assert.equal(read(), null);
  }
  state.directory = directory;
  state.canonicalPath = 'D:\\redirected';
  assert.equal(read(), null);
  state.canonicalPath = expectedExecution.userDataDirectory;
  assert.deepEqual(read(), expectedExecution);
});

test('a failed startup leaves the reader disabled until it is constructed again', () => {
  const { settings, state, dependencies } = fixture();
  const success = state.result;
  state.result = { ...success, status: 1 };
  const read = createWindowsExecutionReader(settings, dependencies);
  state.result = success;
  assert.equal(read(), null);
  assert.equal(state.launches.length, 1);
  assert.equal(state.statReads, 0);
  assert.deepEqual(createWindowsExecutionReader(settings, dependencies)(), expectedExecution);
});
