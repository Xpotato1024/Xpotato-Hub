import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { runnerAssets, runnerSource } from './assets.mjs';

const executable = process.env.RUNNER_SEA_TEST_EXE;

function stripSeaWarning(stderr, binary) {
  const warning = /^\(node:[0-9]+\) ExperimentalWarning: Single executable application is an experimental feature and might change at any time\r?\n\(Use `(xpotato-runner|runner-fixture) --trace-warnings \.\.\.` to show where the warning was created\)\r?\n/u.exec(stderr);
  return warning?.[1] === binary ? stderr.slice(warning[0].length) : stderr;
}

test('SEA stderr filtering preserves a warning for a different binary', () => {
  const warning = '(node:17280) ExperimentalWarning: Single executable application is an experimental feature and might change at any time\r\n';
  const stderr = warning + '(Use `runner-fixture --trace-warnings ...` to show where the warning was created)\r\nUnexpected stderr\n';
  assert.equal(stripSeaWarning(stderr, 'runner-fixture'), 'Unexpected stderr\n');
  assert.equal(stripSeaWarning(stderr, 'xpotato-runner'), stderr);
});

test('Runner SEA assets exactly cover CLI static imports', () => {
  const assets = new URL('./assets.mjs', import.meta.url).href;
  const result = spawnSync(process.execPath, ['--experimental-vm-modules', '--input-type=module', '-e',
    `import { verifyRunnerAssets } from ${JSON.stringify(assets)}; verifyRunnerAssets();`,
  ], { encoding: 'utf8', timeout: 10000 });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
});

test('the embedded CLI rejects configuration, identity and command overrides before authority lookup', () => {
  const entry = fileURLToPath(new URL('local-runner/cli.mjs', runnerSource));
  // Node 24 emits an uncoded experimental warning on the first SQLite import.
  const preload = `data:text/javascript,${encodeURIComponent(`
    const emitWarning = process.emitWarning;
    process.emitWarning = function (message, type, ...args) {
      if (type === 'ExperimentalWarning' &&
          message === 'SQLite is an experimental feature and might change at any time') return;
      return emitWarning.call(this, message, type, ...args);
    };
    try {
      await import('node:sqlite');
    } finally {
      process.emitWarning = emitWarning;
    }
  `)}`;
  for (const args of [
    ['provider-observe', 'codex'],
    ['provider-observe', 'anthropic', '--cert', 'foreign.pem'],
    ['provider-observe', 'google-antigravity', '--runner', 'other-runner'],
    ['provider-observe', 'google-antigravity', '--executable', 'foreign.exe'],
  ]) {
    const denied = spawnSync(process.execPath, ['--import', preload, entry, ...args], {
      encoding: 'utf8', timeout: 10_000,
    });
    assert.ifError(denied.error);
    assert.equal(denied.status, 1);
    assert.equal(denied.stdout, '');
    assert.equal(denied.stderr.trim(), 'Usage: provider-observe <google-antigravity|anthropic>');
  }
});

test('Runner SEA help and argument rejection with an empty PATH', {
  skip: !executable && 'Set RUNNER_SEA_TEST_EXE to the built Windows executable',
}, () => {
  assert.equal(process.platform, 'win32');
  assert.ok(isAbsolute(executable));
  const cwd = dirname(executable);
  assert.ok(isAbsolute(process.env.TEMP ?? ''), 'Set TEMP to an absolute disposable directory');
  const env = { SystemRoot: process.env.SystemRoot, TEMP: process.env.TEMP, TMP: process.env.TEMP, PATH: '' };

  const invoke = (args, status) => {
    const result = spawnSync(executable, args, { cwd, env, encoding: 'utf8', timeout: 15000 });
    assert.ifError(result.error);
    assert.equal(result.status, status, result.stderr);
    return result;
  };

  const help = invoke(['--help'], 0);
  assert.match(help.stdout, /Usage: xpotato-runner\.exe .*<fingerprint\|join\|status\|run\|watch>/);
  assert.match(help.stdout, /xpotato-runner\.exe <absolute Runner config JSON> workspace-inventory <attempt UUID>/u);
  assert.match(help.stdout, /xpotato-runner\.exe provider-observe <google-antigravity\|anthropic>/u);
  const invalid = invoke(['relative-runner.json', 'status'], 1);
  assert.match(invalid.stderr, /^Config paths must be absolute\s*$/m);
  assert.equal(invalid.stdout, '');

  const invalidAttempt = invoke(['relative-runner.json', 'workspace-inventory', '../foreign'], 1);
  assert.match(invalidAttempt.stderr, /^Expected a lowercase Runner attempt UUID\s*$/mu);
  assert.equal(invalidAttempt.stdout, '');
  assert.doesNotMatch(invalidAttempt.stderr, /relative-runner\.json|foreign/u);

  for (const args of [
    ['provider-observe'], ['provider-observe', 'codex'], ['provider-observe', 'anthropic', '--cert', 'foreign.pem'],
  ]) {
    const denied = invoke(args, 1);
    assert.equal(denied.stdout, '');
    assert.equal(stripSeaWarning(denied.stderr, 'xpotato-runner').trim(), 'Usage: provider-observe <google-antigravity|anthropic>');
  }
});

test('fixture SEA dispatches only the two explicit provider selectors and reports the one-shot result', {
  skip: !executable && 'Set RUNNER_SEA_TEST_EXE and registered TEMP to exercise the SEA dispatcher',
  timeout: 90_000,
}, t => {
  assert.equal(process.platform, 'win32');
  assert.ok(isAbsolute(process.env.TEMP ?? ''));
  const dir = mkdtempSync(join(realpathSync.native(process.env.TEMP), 'runner-observe-sea-'));
  t.after(() => rmSync(dir, { recursive: true }));
  const env = { SystemRoot: process.env.SystemRoot, PATH: '', TEMP: dir, TMP: dir };
  const output = join(dir, 'runner-fixture.exe');
  const config = join(dir, 'sea.json');
  const fixture = join(dir, 'observation-fixture.mjs');
  // Replace only the observation call in this test-built binary so it cannot
  // consult the host's enrollment or run a real provider.
  writeFileSync(fixture, `
export { isRunnerObservationProvider } from './real-provider-observe.mjs';
export async function runWindowsProviderObservation(provider) {
  if (arguments.length !== 1) throw new Error('Unexpected observation authority input');
  return { recorded: provider === 'google-antigravity' };
}
`);
  const assets = Object.fromEntries(runnerAssets.map(name => [name, fileURLToPath(new URL(name, runnerSource))]));
  assets['local-runner/real-provider-observe.mjs'] = assets['local-runner/provider-observe-windows.mjs'];
  assets['local-runner/provider-observe-windows.mjs'] = fixture;
  writeFileSync(config, JSON.stringify({ main: fileURLToPath(new URL('./launcher.cjs', import.meta.url)),
    output, assets, execArgvExtension: 'none' }));
  execFileSync(process.execPath, ['--build-sea', config], { cwd: dir, env, timeout: 30_000 });
  const invoke = (...args) => spawnSync(output, args, { cwd: dir, env, encoding: 'utf8', timeout: 10_000 });
  const google = invoke('provider-observe', 'google-antigravity');
  assert.ifError(google.error);
  assert.equal(google.status, 0, google.stderr);
  assert.deepEqual(JSON.parse(google.stdout), { recorded: true });
  const claude = invoke('provider-observe', 'anthropic');
  assert.ifError(claude.error);
  assert.equal(claude.status, 1);
  assert.equal(claude.stdout, '');
  assert.equal(stripSeaWarning(claude.stderr, 'runner-fixture').trim(), 'Registered provider observation unavailable');
});
