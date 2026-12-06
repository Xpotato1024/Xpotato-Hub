import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { dirname, isAbsolute } from 'node:path';
import test from 'node:test';

const executable = process.env.RUNNER_SEA_TEST_EXE;

test('Runner SEA assets exactly cover CLI static imports', () => {
  const assets = new URL('./assets.mjs', import.meta.url).href;
  const result = spawnSync(process.execPath, ['--experimental-vm-modules', '--input-type=module', '-e',
    `import { verifyRunnerAssets } from ${JSON.stringify(assets)}; verifyRunnerAssets();`,
  ], { encoding: 'utf8', timeout: 10000 });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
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
  const invalid = invoke(['relative-runner.json', 'status'], 1);
  assert.match(invalid.stderr, /^Config paths must be absolute\s*$/m);
  assert.equal(invalid.stdout, '');

  const invalidAttempt = invoke(['relative-runner.json', 'workspace-inventory', '../foreign'], 1);
  assert.match(invalidAttempt.stderr, /^Expected a lowercase Runner attempt UUID\s*$/mu);
  assert.equal(invalidAttempt.stdout, '');
  assert.doesNotMatch(invalidAttempt.stderr, /relative-runner\.json|foreign/u);
});
