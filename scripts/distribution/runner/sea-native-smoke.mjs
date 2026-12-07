import assert from 'node:assert/strict';
import { execFile, execFileSync, spawnSync } from 'node:child_process';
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
      return recorded.attemptId;
    };
    const settings = JSON.parse(readFileSync(configPath, 'utf8'));
    const setBudget = (workspaceBudgetBytes) => writeFileSync(configPath, JSON.stringify({ ...settings, workspaceBudgetBytes }));
    setBudget(Number.MAX_SAFE_INTEGER);
    hub.dispatchGit(runnerId, 'linked-proof', 'fixture', headSha);
    await runAssignment('linked-proof', { status: 'matched', headSha, dirty: false });
    assert.deepEqual(snapshot(), before, 'Git preflight changed the fixture worktrees or Git metadata');
    assert.deepEqual(readdirSync(workspaceRoot), [], 'Git preflight created a Codex job');
    console.log(`Linked worktree read-only result recorded by Hub at ${headSha}.`);

    hub.dispatch(runnerId, 'sum-proof', arithmeticBrief);
    await assert.rejects(invoke('workspace-config'), (error) => {
      assert.equal(error.code, 1);
      const report = JSON.parse(error.stdout);
      assert.equal(report.workspaceRoot, workspaceRoot);
      assert.equal(report.budgetSatisfied, false);
      return true;
    });
    await assert.rejects(invoke('run'), (error) => {
      assert.equal(error.code, 1);
      assert.deepEqual(JSON.parse(error.stdout), { state: 'waiting-for-workspace-capacity', workId: 'sum-proof' });
      return true;
    });
    assert.equal(hub.inspect().tasks.find(task => task.workId === 'sum-proof').startedAt, null);
    assert.deepEqual(readdirSync(workspaceRoot), []);
    setBudget(0);
    assert.equal((await invoke('workspace-config')).budgetSatisfied, true);
    const attemptId = await runAssignment('sum-proof', { status: 'completed', answer: 42 });
    assert.deepEqual(readdirSync(workspaceRoot), [attemptId], 'Expected the workspace for the single recorded arithmetic attempt');
    console.log('Arithmetic result 42 recorded by Hub using the synthetic Codex executable.');

    const { stateDir } = settings;
    const [journal, ...otherState] = readdirSync(stateDir);
    assert.match(journal, /^outbox-[0-9a-f]{64}\.sqlite$/u);
    assert.deepEqual(otherState, [], 'Expected a stopped Runner with one journal');
    const stateBefore = checkoutSnapshot(stateDir);
    const workspaceBefore = checkoutSnapshot(workspaceRoot);
    const inventory = () => spawnSync(runner, [configPath, 'workspace-inventory', attemptId], {
      cwd: dir, env, encoding: 'utf8', timeout: 25000,
    });
    const report = inventory();
    assert.ifError(report.error);
    assert.equal(report.status, 0, report.stderr);
    assert.deepEqual(JSON.parse(report.stdout), {
      attemptId, journal: 'no-attempt-record', execution: 'not-verified', handoff: 'unproven',
      workspace: 'residual-unverified', attemptEvidence: 'unknown',
      git: { verification: 'unsupported', ignored: 'unknown', untracked: 'unknown', detached: 'unknown', unpublished: 'unknown' },
    });
    assert.deepEqual(checkoutSnapshot(stateDir), stateBefore);
    assert.deepEqual(checkoutSnapshot(workspaceRoot), workspaceBefore);

    // A ready bridge assignment must never fall through to the packaged arithmetic worker.
    const workId = 'a'.repeat(64);
    const releasedAt = Date.now();
    const { fingerprint } = hub.inspect().runners.find(entry => entry.runner === runnerId);
    const release = { runner: runnerId, fingerprint, repoId: 'fixture', taskId: 'fixture-review',
      attemptId: `correction:${workId}`, repositoryId: '123', prId: '456', number: 1,
      baseSha: '1'.repeat(40), headSha, file: 'fixture.txt', expectedBytes: 0,
      expectedSha256: createHash('sha256').digest('hex'), releasedAt, expiresAt: releasedAt + 60_000 };
    const assignment = hub.releaseCorrection(workId, release, () => true);
    hub.activateCorrectionBridge(workId, release, assignment.attemptId);
    const queued = hub.inspect().tasks.find(task => task.workId === workId);
    assert.equal(queued.startedAt, null);
    assert.deepEqual(await invoke('run'), { state: 'idle', replayed: 0 });
    assert.deepEqual(hub.inspect().tasks.find(task => task.workId === workId), queued);
    assert.deepEqual(checkoutSnapshot(workspaceRoot), workspaceBefore);
    console.log('The packaged Runner left the registered correction unstarted and created no workspace.');

    writeFileSync(join(stateDir, `${journal}-journal`), 'synthetic busy marker\n', { flag: 'wx' });
    const busyState = checkoutSnapshot(stateDir);
    const rejected = inventory();
    assert.ifError(rejected.error);
    assert.equal(rejected.status, 1, rejected.stderr);
    assert.equal(rejected.stdout, '');
    // The runtime warning can precede or follow the application error.
    const seaWarning = /^\(node:\d+\) ExperimentalWarning: Single executable application is an experimental feature and might change at any time\r?\n\(Use `(?:node|xpotato-runner(?:\.exe)?) --trace-warnings \.\.\.` to show where the warning was created\)\r?\n/mu;
    assert.equal(rejected.stderr.replace(seaWarning, '').trimEnd(),
      'Workspace inventory unavailable: check the local Runner config, journal, and canonical paths');
    assert.deepEqual(checkoutSnapshot(stateDir), busyState);
    assert.deepEqual(checkoutSnapshot(workspaceRoot), workspaceBefore);
    console.log('Workspace inventory inspected the stopped Runner journal and refused a synthetic sidecar with PATH empty.');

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
