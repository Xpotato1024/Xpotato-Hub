import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { lstatSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { arithmeticBrief, fixtureEnvironment, withRunnerFixture } from './runner-fixture.mjs';

const runFile = promisify(execFile);

function checkoutSnapshot(root) {
  return readdirSync(root, { recursive: true }).sort().map(name => {
    const path = join(root, name);
    const stat = lstatSync(path, { bigint: true });
    if (stat.isDirectory()) return [name, stat.mtimeNs];
    assert.ok(stat.isFile(), 'Expected a regular synthetic Git fixture file');
    return [name, stat.mtimeNs, createHash('sha256').update(readFileSync(path)).digest('hex')];
  });
}

async function smoke(dir, runner, gitExe, openssl) {
  // Pass only the environment needed by the native fixtures and launcher.
  const env = fixtureEnvironment(dir);
  const gitEnv = {
    ...env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_ATTR_NOSYSTEM: '1', GIT_ALLOW_PROTOCOL: '', GIT_TERMINAL_PROMPT: '0',
  };
  const git = (...args) => execFileSync(gitExe, args, {
    cwd: dir, env: gitEnv, encoding: 'utf8', timeout: 15000, stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
  const repo = join(dir, 'fixture-repo');
  const linked = join(dir, 'fixture-linked');
  git('init', '--template=', repo);
  writeFileSync(join(repo, 'fixture.txt'), 'synthetic fixture\n');
  git('-C', repo, 'add', 'fixture.txt');
  git('-C', repo, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid',
    '-c', 'commit.gpgSign=false', 'commit', '-m', 'fixture');
  git('-C', repo, 'worktree', 'add', '--detach', linked, 'HEAD');
  const headSha = git('-C', linked, 'rev-parse', 'HEAD');
  const snapshot = () => [checkoutSnapshot(repo), checkoutSnapshot(linked)];
  const before = snapshot();

  const gitPreflight = { executable: gitExe, checkouts: {
    fixture: { worktree: realpathSync.native(linked), commonGitDir: realpathSync.native(join(repo, '.git')) },
  } };
  await withRunnerFixture(dir, openssl, { gitPreflight }, async ({ hub, configPath, runnerId, workspaceRoot, register }) => {
    const invoke = async (command, input) => {
      // Run asynchronously so the real loopback HTTPS server can serve the child.
      const child = runFile(runner, [configPath, command], { cwd: dir, env, timeout: 25000 });
      child.child.stdin.end(input);
      const { stdout } = await child;
      return JSON.parse(stdout);
    };
    await register(invoke);

    const runAssignment = async (workId, result) => {
      assert.deepEqual(await invoke('run'), { state: 'returned', workId, result });
      const recorded = hub.inspect().tasks.find(task => task.workId === workId);
      assert.ok(Number.isSafeInteger(recorded.startedAt), `Missing start receipt for ${workId}`);
      assert.deepEqual(recorded.result, result);
    };
    hub.dispatchGit(runnerId, 'linked-proof', 'fixture', headSha);
    await runAssignment('linked-proof', { status: 'matched', headSha, dirty: false });
    assert.deepEqual(snapshot(), before, 'Git preflight changed the fixture worktrees or Git metadata');
    assert.deepEqual(readdirSync(workspaceRoot), [], 'Git preflight created a Codex job');
    console.log(`Linked worktree read-only result recorded by Hub at ${headSha}.`);

    hub.dispatch(runnerId, 'sum-proof', arithmeticBrief);
    await runAssignment('sum-proof', { status: 'completed', answer: 42 });
    assert.equal(readdirSync(workspaceRoot).length, 1, 'Expected one isolated arithmetic job');
    console.log('Arithmetic result 42 recorded by Hub using the synthetic Codex executable.');
    assert.deepEqual(readdirSync(dir).filter(name => name.startsWith('runner-sea-run-')), [],
      'Runner left extracted SEA sources behind');
  });
}

const [runner, gitExe, openssl, scratch, ...extra] = process.argv.slice(2);
assert.equal(process.platform, 'win32');
assert.equal(process.versions.node.split('.')[0], '26');
assert.ok(!extra.length && [runner, gitExe, openssl, scratch].every(path => path && isAbsolute(path)),
  'Usage: node sea-native-smoke.mjs <Runner exe> <native Git exe> <OpenSSL exe> <disposable scratch directory>');
const root = realpathSync.native(scratch);
const repoRoot = realpathSync.native(fileURLToPath(new URL('../../../', import.meta.url)));
const fromRepo = relative(repoRoot, root);
assert.ok(fromRepo === '..' || fromRepo.startsWith(`..${sep}`) || isAbsolute(fromRepo),
  'Scratch directory must be outside the repository');
assert.ok(lstatSync(root).isDirectory() && dirname(root) !== root, 'Expected a disposable scratch directory');
const dir = mkdtempSync(join(root, 'runner-sea-smoke-'));
try {
  await smoke(dir, runner, gitExe, openssl);
} finally {
  assert.equal(realpathSync.native(dir), dir, 'Smoke directory identity changed');
  assert.equal(dirname(dir), root);
  rmSync(dir, { recursive: true });
}
