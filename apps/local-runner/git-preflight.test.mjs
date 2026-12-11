import assert from 'node:assert/strict';
import { ChildProcess, execFileSync } from 'node:child_process';
import { mkdtemp, readFile, realpath, rename, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import test from 'node:test';
import { GIT_PROFILE, gitScope } from './git-contract.mjs';
import { createGitPreflight } from './git-preflight.mjs';
import { runOnce } from './runner.mjs';
import { openOutbox } from './sqlite.mjs';
import { openHub } from './storage.mjs';

const SHA = 'a'.repeat(40);
const OTHER = 'b'.repeat(40);
const noCodex = () => assert.fail('Git preflight called Codex');

function setup(t, path = ':memory:', cleanup = () => {}) {
  let hub = openHub(path);
  const outbox = openOutbox(path === ':memory:' ? path : path + '-outbox');
  t.after(async () => { outbox.close(); hub.close(); await cleanup(); });
  const enroll = (runner) => {
    const now = Date.now();
    const identity = { fingerprint: runner, validFrom: now - 1000, validTo: now + 60000 };
    hub.join(identity, hub.invite(runner).token);
    hub.approve(runner, runner);
    return identity;
  };
  const a = enroll('runner-a');
  const b = enroll('runner-b');
  const request = async (action, body) => {
    if (action === 'claim') return hub.claim(a, body?.reviewProfile, body?.gitProfile);
    const args = [a, body.workId, body.attemptId];
    return action === 'start' ? hub.start(...args) : hub.result(...args, body.result);
  };
  return { get hub() { return hub; }, reopen() { hub.close(); hub = openHub(path); }, outbox, a, b, request };
}

test('Git grants bind dispatch, claim, and result to one authenticated Runner and repository', async (t) => {
  const { hub, a, b, outbox } = setup(t);
  assert.throws(() => hub.dispatchGit('runner-a', 'work-a', 'intended', SHA), { status: 403 });
  assert.throws(() => hub.approveGit('runner-a', b.fingerprint, 'intended'), { status: 409 });
  hub.approveGit('runner-a', a.fingerprint, 'intended');
  assert.throws(() => hub.dispatchGit('runner-b', 'work-a', 'intended', SHA), { status: 403 });
  assert.throws(() => hub.dispatchGit('runner-a', 'work-a', 'foreign', SHA), { status: 403 });
  assert.throws(() => hub.dispatchGit('runner-a', 'work-a', 'C:/outside', SHA), { status: 400 });
  assert.throws(() => hub.dispatchGit('runner-a', 'work-a', 'intended', 'HEAD'), { status: 400 });
  const dispatch = hub.dispatchGit('runner-a', 'work-a', 'intended', SHA);
  assert.deepEqual(hub.dispatchGit('runner-a', 'work-a', 'intended', SHA), dispatch);
  assert.throws(() => hub.dispatchGit('runner-a', 'work-a', 'intended', OTHER), { status: 409 });
  assert.equal(hub.claim(a), null);
  assert.equal(hub.claim(b, undefined, GIT_PROFILE), null);
  const task = hub.claim(a, undefined, GIT_PROFILE);
  assert.deepEqual(task.scope, gitScope('intended'));
  assert.deepEqual(hub.claim(a, undefined, GIT_PROFILE), task);
  for (const extra of [{ cwd: 'C:/outside' }, { argv: [] }, { executable: 'git' }, { url: 'https://outside' },
    { shell: true }, { worktree: 'C:/outside', commonGitDir: 'C:/outside/.git' }]) {
    await assert.rejects(runOnce(async () => ({ ...task, ...extra }), outbox, noCodex, { launchGit: noCodex }), { status: 400 });
  }
  assert.throws(() => hub.start(b, task.workId, task.attemptId), { status: 404 });
  assert.throws(() => hub.result(b, task.workId, task.attemptId, {}), { status: 404 });
  assert.equal(hub.claim(a, undefined, GIT_PROFILE).startedAt, null);
  hub.start(a, task.workId, task.attemptId);
  assert.throws(() => hub.result(a, task.workId, task.attemptId, { status: 'matched', headSha: OTHER, dirty: false }), { status: 409 });
  assert.throws(() => hub.result(a, task.workId, task.attemptId, { status: 'error', code: 'git-exit', approved: true }), { status: 400 });
  hub.reconcile('runner-a', task.workId, task.attemptId, 'stopped-confirmed', 'fixture stopped');
  hub.dispatchGit('runner-a', 'work-next', 'intended', SHA);
  assert.throws(() => hub.result(a, task.workId, task.attemptId, { status: 'matched', headSha: SHA, dirty: false }), {
    status: 409, receipt: { status: 'reconciled', workId: task.workId, attemptId: task.attemptId,
      disposition: 'stopped-confirmed', reconciledAt: hub.inspect().tasks[0].reconciliation.reconciledAt },
  });
  assert.equal(hub.claim(a, undefined, GIT_PROFILE).workId, 'work-next');
});

test('Git result receipt loss replays the same attempt without relaunching', async (t) => {
  const { hub, a, outbox, request } = setup(t);
  hub.approveGit('runner-a', a.fingerprint, 'intended');
  hub.dispatchGit('runner-a', 'work-a', 'intended', SHA);
  const result = { status: 'matched', headSha: SHA, dirty: false };
  await assert.rejects(runOnce(async (action, body) => {
    const response = await request(action, body);
    if (action === 'result') throw new Error('receipt lost');
    return response;
  }, outbox, noCodex, { launchGit: async () => result }), /receipt lost/u);
  assert.equal(outbox.pending().length, 1);
  const recorded = hub.inspect().tasks[0];
  assert.deepEqual(recorded.result, result);
  assert.deepEqual(await runOnce(request, outbox, noCodex, { launchGit: noCodex }), { state: 'idle', replayed: 1 });
  assert.deepEqual(hub.inspect().tasks[0], recorded);
  assert.deepEqual(outbox.pending(), []);
});

const scratch = process.env.HUB_GIT_TEST_ROOT;
const executable = process.env.HUB_GIT_TEST_EXE;

test('disposable checkout uses real Git for match, dirty, scope denial, exit and timeout', {
  skip: !(scratch && executable) && 'Set HUB_GIT_TEST_ROOT and HUB_GIT_TEST_EXE',
}, async (t) => {
  assert.ok(isAbsolute(scratch) && isAbsolute(executable));
  const parent = await realpath(scratch);
  const dir = await mkdtemp(join(parent, 'preflight-'));
  assert.equal(await realpath(dir), dir);
  const fixture = setup(t, join(dir, 'hub.sqlite'), () => rm(dir, { recursive: true, force: true }));
  const intended = join(dir, 'intended');
  const foreign = join(dir, 'foreign');
  const empty = join(dir, 'empty');
  const env = { SYSTEMROOT: process.env.SYSTEMROOT, WINDIR: process.env.WINDIR,
    GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' };
  const git = (...args) => execFileSync(executable, args, { cwd: dir, env, timeout: 5000, encoding: 'utf8' });
  for (const path of [intended, foreign, empty]) git('init', '--template=', path);
  const file = join(intended, 'tracked.txt');
  await writeFile(file, 'fixture\n');
  git('-C', intended, 'add', 'tracked.txt');
  git('-C', intended, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-m', 'fixture');
  const headSha = git('-C', intended, 'rev-parse', 'HEAD').trim();
  const config = { executable, checkouts: { intended, nested: join(intended, '.git'), empty } };
  const launchGit = createGitPreflight(config);
  fixture.hub.approveGit('runner-a', fixture.a.fingerprint, 'intended');
  fixture.hub.approveGit('runner-a', fixture.a.fingerprint, 'hub-only');
  fixture.reopen();
  const run = async (workId, repoId, sha, observe = undefined) => {
    fixture.hub.dispatchGit('runner-a', workId, repoId, sha);
    fixture.reopen();
    return (await runOnce(fixture.request, fixture.outbox, noCodex, { launchGit, openGitObservation: observe })).result;
  };
  const index = join(intended, '.git', 'index');
  const before = await readFile(index);
  let cleanObservations=0, observedPid;
  const seen=await run('clean','intended',headSha, ({acknowledged,assignment}) => {
    const live=fixture.hub.inspect().tasks.find(task=>task.workId==='clean');
    assert.equal(acknowledged.attemptId,live.attemptId);
    assert.equal(acknowledged.startedAt,live.startedAt);
    assert.deepEqual(assignment,{profile:GIT_PROFILE,repoId:'intended',expectedSha:headSha});
    return {
      child(child) {
        assert.ok(child instanceof ChildProcess);
        assert.equal(child.spawnfile,executable);
        child.once('spawn',()=>{cleanObservations++;observedPid=child.pid;});
      },
      close() {},
    };
  });
  assert.deepEqual(seen,{status:'matched',headSha,dirty:false});
  assert.equal(cleanObservations,1);
  assert.ok(Number.isSafeInteger(observedPid) && observedPid>0);
  assert.deepEqual(await run('wrong-head', 'intended', OTHER), { status: 'mismatch', headSha, dirty: false });
  assert.throws(() => fixture.hub.dispatchGit('runner-a', 'foreign', 'foreign', headSha), { status: 403 });
  assert.deepEqual(await run('missing', 'hub-only', headSha), { status: 'error', code: 'local-grant-missing' });
  await writeFile(join(intended, 'private-name.txt'), 'fixture secret\n');
  assert.deepEqual(await run('untracked', 'intended', headSha), { status: 'dirty', headSha, dirty: true });
  assert.deepEqual(await run('wrong-and-dirty', 'intended', OTHER), { status: 'mismatch', headSha, dirty: true });
  assert.deepEqual(await readFile(index), before);
  const saved = JSON.stringify(fixture.hub.inspect());
  for (const privateValue of ['private-name.txt', 'fixture secret', intended, executable]) assert.ok(!saved.includes(privateValue));
  const task = (repoId) => ({ scope: gitScope(repoId), expectedSha: headSha });
  assert.deepEqual(await launchGit(task('nested')), { status: 'error', code: 'checkout-identity' });
  assert.deepEqual(await launchGit(task('empty')), { status: 'error', code: 'git-exit' });
  const fastDeadline = createGitPreflight(config, { timeoutMs: 1 });
  assert.deepEqual(await fastDeadline(task('intended')), { status: 'error', code: 'timeout' });
  git('-C', intended, 'config', 'filter.fixture.clean', 'fixture-command-must-not-run');
  assert.deepEqual(await launchGit(task('intended')), { status: 'error', code: 'unsupported-checkout' });
  git('-C', intended, 'config', '--unset', 'filter.fixture.clean');

  const linked = join(dir, 'linked checkout');
  const commonGitDir = join(intended, '.git');
  git('-C', intended, 'worktree', 'add', '--detach', linked, headSha);
  assert.equal(git('-C', linked, 'rev-parse', '--abbrev-ref', 'HEAD').trim(), 'HEAD');
  const gitDir = await realpath(git('-C', linked, 'rev-parse', '--absolute-git-dir').trim());
  const linkedEntry = { worktree: linked, commonGitDir };
  const approveLocal = (entry = linkedEntry) => createGitPreflight({ executable, checkouts: { linked: entry } });
  const linkedTask = task('linked');
  const identityError = { status: 'error', code: 'checkout-identity' };
  const unsupported = { status: 'error', code: 'unsupported-checkout' };
  assert.deepEqual(await approveLocal(linked)(linkedTask), identityError);
  assert.throws(() => approveLocal({ worktree: linked }), { status: 400 });
  assert.deepEqual(await approveLocal({ ...linkedEntry, commonGitDir: join(foreign, '.git') })(linkedTask), identityError);
  const alias = join(dir, 'alias');
  await symlink(commonGitDir, alias, process.platform === 'win32' ? 'junction' : 'dir');
  assert.deepEqual(await approveLocal({ ...linkedEntry, commonGitDir: alias })(linkedTask), identityError);

  const launchLinked = approveLocal();
  assert.throws(() => fixture.hub.dispatchGit('runner-a', 'linked-before-grant', 'linked', headSha), { status: 403 });
  fixture.hub.approveGit('runner-a', fixture.a.fingerprint, 'linked');
  assert.deepEqual(await run('linked-hub-only', 'linked', headSha), { status: 'error', code: 'local-grant-missing' });
  fixture.hub.dispatchGit('runner-a', 'linked-approved', 'linked', headSha);
  const indexPath = join(gitDir, 'index');
  const linkedIndex = await readFile(indexPath);
  const proof = await runOnce(fixture.request, fixture.outbox, noCodex, { launchGit: launchLinked });
  assert.deepEqual(proof.result, { status: 'matched', headSha, dirty: false });
  assert.deepEqual(await launchLinked({ ...linkedTask, expectedSha: OTHER }), { status: 'mismatch', headSha, dirty: false });
  const untracked = join(linked, 'untracked.txt');
  await writeFile(untracked, 'untracked\n');
  assert.deepEqual(await launchLinked(linkedTask), { status: 'dirty', headSha, dirty: true });
  await rm(untracked);
  await writeFile(join(linked, 'tracked.txt'), 'modified\n');
  assert.deepEqual(await launchLinked(linkedTask), { status: 'dirty', headSha, dirty: true });
  assert.deepEqual(await readFile(indexPath), linkedIndex);

  const pointer = join(linked, '.git');
  const originalPointer = join(linked, '.git-fixture-original');
  const pointerBytes = await readFile(pointer);
  const pointerId = await stat(pointer, { bigint: true });
  // Git for Windows can mark .git hidden, which prevents opening it for truncation.
  await rename(pointer, originalPointer);
  try {
    await writeFile(pointer, `gitdir: ${join(foreign, '.git')}\n`, { flag: 'wx' });
    assert.deepEqual(await approveLocal()(linkedTask), identityError);
    await writeFile(pointer, 'x'.repeat(4097));
    assert.deepEqual(await approveLocal()(linkedTask), unsupported);

    await writeFile(pointer, pointerBytes);
    const replacementId = await stat(pointer, { bigint: true });
    assert.notEqual(replacementId.ino, pointerId.ino);
    assert.deepEqual(await approveLocal()(linkedTask), { status: 'dirty', headSha, dirty: true });
    assert.deepEqual(await launchLinked(linkedTask), identityError);
  } finally {
    await rm(pointer, { force: true });
    await rename(originalPointer, pointer);
  }

  for (const [path, value] of [
    [join(gitDir, 'commondir'), `${join(foreign, '.git')}\n`],
    [join(gitDir, 'gitdir'), `${join(intended, '.git')}\n`],
  ]) {
    const original = await readFile(path);
    await writeFile(path, value);
    try {
      assert.deepEqual(await approveLocal()(linkedTask), identityError);
    } finally {
      await writeFile(path, original);
    }
  }

  const commonConfig = join(commonGitDir, 'config');
  for (const [key, value] of [['include.path', join(foreign, '.git', 'config')], ['extensions.worktreeConfig', 'true']]) {
    const preflight = approveLocal();
    git('config', '--file', commonConfig, key, value);
    assert.deepEqual(await preflight(linkedTask), unsupported);
    git('config', '--file', commonConfig, '--unset', key);
  }
  const worktreeConfig = join(gitDir, 'config.worktree');
  await writeFile(worktreeConfig, '[core]\n\tbare = true\n');
  assert.deepEqual(await approveLocal()(linkedTask), unsupported);
  await rm(worktreeConfig);
  const alternates = join(commonGitDir, 'objects', 'info', 'alternates');
  await writeFile(alternates, `${join(foreign, '.git', 'objects')}\n`);
  assert.deepEqual(await approveLocal()(linkedTask), unsupported);
});
