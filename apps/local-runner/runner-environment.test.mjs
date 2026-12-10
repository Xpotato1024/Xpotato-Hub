import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { PROFILE, sumBrief } from './protocol.mjs';
import { codexEnvironment, codexInvocation, launchCodex } from './runner.mjs';
import { workspaceAllocation } from './workspace-allocation.mjs';

const parentEnv = {
  PATH: 'fixture-path',
  HOME: 'fixture-home',
  USERPROFILE: 'fixture-user-profile',
  userprofile: 'fixture-user-profile-alias',
  HOMEDRIVE: 'fixture-home-drive',
  CODEX_HOME: 'fixture-parent-override',
  OPENAI_API_KEY: 'fixture-openai-key',
  ANTHROPIC_API_KEY: 'fixture-anthropic-key',
  UNRELATED_SECRET: 'fixture-secret',
  TEMP: 'fixture-parent-temp',
  TMP: 'fixture-parent-tmp',
};

const testRoot = process.env.HUB_PILOT_TEST_ROOT;

test('default pilot binds the child and workspace allocation to the OS account home', { skip: !testRoot }, (t) => {
  const fixture = mkdtempSync(join(realpathSync.native(testRoot), 'runner-profile-'));
  t.after(() => rmSync(fixture, { recursive: true }));
  const home = join(fixture, 'account');
  const stateDir = join(home, 'xpotato', 'runner');
  const workspaceRoot = join(home, 'xpotato', 'workspaces');
  const outside = join(fixture, 'outside');
  for (const path of [stateDir, workspaceRoot, outside]) mkdirSync(path, { recursive: true });
  const configPath = join(stateDir, 'runner.json');
  writeFileSync(configPath, '{}');
  const config = {
    stateDir, workspaceRoot,
    caFile: join(stateDir, 'ca.pem'),
    certFile: join(stateDir, 'client.pem'),
    keyFile: join(stateDir, 'client.key.pem'),
    executable: join(fixture, 'codex.exe'),
  };
  t.mock.method(os, 'userInfo', () => ({ homedir: home }));
  const allocation = workspaceAllocation(config, configPath);
  const attemptId = '00000000-0000-4000-8000-000000000001';
  const cwd = allocation.checkAttempt(attemptId).path;
  assert.equal(cwd, join(workspaceRoot, attemptId));
  assert.deepEqual(codexEnvironment(undefined, cwd, parentEnv), {
    PATH: parentEnv.PATH,
    [process.platform === 'win32' ? 'USERPROFILE' : 'HOME']: home,
    TEMP: cwd,
    TMP: cwd,
    RUST_LOG: 'error',
  });

  assert.throws(() => workspaceAllocation({ ...config, workspaceRoot: outside }, configPath), /Unsafe Runner workspace layout/u);
  assert.throws(() => workspaceAllocation({ ...config, stateDir: outside }, configPath), /Unsafe Runner workspace layout/u);
  assert.throws(() => workspaceAllocation({ ...config, codexHome: workspaceRoot }, configPath), /Unsafe Runner workspace layout/u);

  const defaultCodexHome = join(home, '.codex');
  mkdirSync(defaultCodexHome);
  const conflictingConfigPath = join(defaultCodexHome, 'runner.json');
  writeFileSync(conflictingConfigPath, '{}');
  assert.throws(() => workspaceAllocation(config, conflictingConfigPath), /Unsafe Runner workspace layout/u);
  const keyFile = join(defaultCodexHome, 'client.key.pem');
  writeFileSync(keyFile, 'fixture-key');
  assert.throws(() => workspaceAllocation({ ...config, keyFile }, configPath), /Unsafe Runner workspace layout/u);
  const codexAlias = join(outside, 'codex');
  symlinkSync(defaultCodexHome, codexAlias, process.platform === 'win32' ? 'junction' : 'dir');
  assert.throws(() => workspaceAllocation({ ...config, keyFile: join(codexAlias, 'client.key.pem') }, configPath),
    /Unsafe Runner workspace layout/u);
  rmSync(defaultCodexHome, { recursive: true });
  symlinkSync(workspaceRoot, defaultCodexHome, process.platform === 'win32' ? 'junction' : 'dir');
  assert.throws(() => allocation.checkAttempt(attemptId), /Unsafe Runner workspace layout/u);
});

test('explicit Codex home comes from Runner configuration', () => {
  assert.equal(codexEnvironment('fixture-configured-home', 'fixture-attempt-directory', parentEnv).CODEX_HOME,
    'fixture-configured-home');
});

test('default arithmetic launch uses the fixed invocation and requires the allocated account home', { skip: !testRoot }, async (t) => {
  const fixture = mkdtempSync(join(realpathSync.native(testRoot), 'runner-launch-'));
  t.after(() => rmSync(fixture, { recursive: true }));
  const home = join(fixture, 'account');
  const task = {
    profile: PROFILE,
    brief: sumBrief('17, 25'),
    attemptId: '00000000-0000-4000-8000-000000000001',
  };
  const cwd = join(home, 'workspaces', task.attemptId);
  mkdirSync(cwd, { recursive: true });
  t.mock.method(os, 'userInfo', () => ({ homedir: home }));

  const config = { executable: process.execPath };
  assert.deepEqual(codexInvocation(config, cwd, task, parentEnv), {
    executable: process.execPath,
    args: ['-a', 'never', 'exec', '-s', 'workspace-write', '--ephemeral', '--skip-git-repo-check',
      '-m', 'gpt-6.2-sol', '-c', 'windows.sandbox="mxc"', '--ignore-user-config', '--ignore-rules',
      '--disable', 'shell_tool', '-c', 'sandbox_workspace_write.network_access=false', '--json', '-'],
    options: {
      cwd, shell: false, windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'],
      env: {
        PATH: parentEnv.PATH,
        [process.platform === 'win32' ? 'USERPROFILE' : 'HOME']: home,
        TEMP: cwd,
        TMP: cwd,
        RUST_LOG: 'error',
      },
    },
    input: 'You are running an isolated arithmetic check. Do the arithmetic without tools. '
      + `Reply with only the decimal integer, without formatting.\n${task.brief}\n`,
  });

  const allocation = {
    defaultHome: fixture,
    createAttempt(attemptId) {
      assert.equal(attemptId, task.attemptId);
      return cwd;
    },
  };
  assert.deepEqual(await launchCodex(config, task, undefined, allocation),
    { status: 'launch-failed' });
  // With the matching home, Node starts and exits on the fixed Codex flags.
  assert.deepEqual(await launchCodex(config, task, undefined, { ...allocation, defaultHome: home }),
    { status: 'worker-failed' });
});
