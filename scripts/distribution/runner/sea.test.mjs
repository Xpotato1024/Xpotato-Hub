import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join } from 'node:path';
import { fileURLToPath } from 'node:url';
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

test('Runner SEA does not admit ambient observation switches or config fields', {
  skip: !executable && 'Set RUNNER_SEA_TEST_EXE to the built Windows executable',
}, () => {
  assert.equal(process.platform, 'win32');
  const cwd = mkdtempSync(join(tmpdir(), 'hub-runner-observation-off-'));
  try {
    const configPath = join(cwd, 'runner.json');
    const env = { SystemRoot: process.env.SystemRoot, TEMP: cwd, TMP: cwd, PATH: '',
      HUB_WORKER_OBSERVATION: '1' };
    const invoke = args => spawnSync(executable, args, {
      cwd, env, encoding: 'utf8', timeout: 15000, windowsHide: true,
    });
    const unknown = invoke([configPath, 'observation']);
    assert.ifError(unknown.error);
    assert.equal(unknown.status, 1);
    assert.equal(unknown.stdout, '');
    assert.match(unknown.stderr, /Pilot only:/u);

    const absent = join(cwd, 'not-opened');
    const normal = { url: 'https://127.0.0.1:9', caFile: absent, certFile: absent, keyFile: absent,
      executable: absent, workspaceRoot: cwd, stateDir: cwd };
    writeFileSync(configPath, JSON.stringify({ ...normal, workerObservation: { enabled: true } }), { flag: 'wx' });
    const extra = invoke([configPath, 'status']);
    assert.ifError(extra.error);
    assert.equal(extra.status, 1);
    assert.equal(extra.stdout, '');
    assert.match(extra.stderr, /^Unexpected request fields\s*$/mu);
    assert.deepEqual(readdirSync(cwd), ['runner.json']);
  } finally { rmSync(cwd, { recursive: true, force: true }); }
});

test('Runner source and SEA cannot derive trusted observation from normal config or process environment', {
  skip: !executable && 'Set RUNNER_SEA_TEST_EXE to the built Windows executable',
}, () => {
  const scratch=mkdtempSync(join(tmpdir(),'runner-observe-disabled-'));
  const config=join(scratch,'runner.json');
  const entry=fileURLToPath(new URL('../../../apps/local-runner/cli.mjs',import.meta.url));
  const absoluteMissing=join(scratch,'not-a-real-file');
  writeFileSync(config,JSON.stringify({url:'https://127.0.0.1:9',caFile:absoluteMissing,certFile:absoluteMissing,
    keyFile:absoluteMissing,executable:absoluteMissing,workspaceRoot:scratch,stateDir:scratch,
    resolveTrustedObservationBinding:{projectId:'forged-project'}}));
  try {
    for(const [bin,first] of [[process.execPath,[entry]],[executable,[]]]) {
      const env={...process.env,HUB_WORKER_OBSERVATION:'1',HUB_RUNNER_OBSERVATION:'1'};
      const denied=spawnSync(bin,[...first,config,'status'],{env,encoding:'utf8',timeout:15000,windowsHide:true});
      assert.ifError(denied.error);
      assert.equal(denied.status,1);
      assert.match(denied.stderr,/Unexpected request fields/);
      assert.doesNotMatch(denied.stderr,/not-a-real-file|forged-project/u);
      assert.equal(denied.stdout,'');
    }
  } finally { rmSync(scratch,{recursive:true,force:true}); }
});
