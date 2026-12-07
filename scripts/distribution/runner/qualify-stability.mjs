import assert from 'node:assert/strict';
import { execFile, fork } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { appendFileSync, lstatSync, mkdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, sep } from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { arithmeticBrief, fixtureEnvironment, withRunnerFixture } from './runner-fixture.mjs';
import { assessStability, profiles, stabilityExitCode } from './stability-evidence.mjs';
import { watchControl } from './stability-watch-control.mjs';

const runFile = promisify(execFile);
const cli = fileURLToPath(new URL('../../../apps/local-runner/cli.mjs', import.meta.url));
const counters = fileURLToPath(new URL('./stability-counters.ps1', import.meta.url));
const usage = 'Usage: node qualify-stability.mjs <smoke|soak> <absolute OpenSSL exe> <absolute pwsh exe> <new absolute evidence directory outside the repository>';

async function beforeDeadline(operation, ms, message) {
  const controller = new AbortController();
  try {
    return await Promise.race([operation, sleep(ms, undefined, { signal: controller.signal }).then(() => { throw new Error(message); })]);
  } finally {
    controller.abort();
  }
}

async function observe(pwsh, dir, runnerPid, workerPath) {
  const { stdout } = await runFile(pwsh, ['-NoProfile', '-NonInteractive', '-File', counters,
    '-RunnerPid', String(runnerPid), '-RunnerPath', realpathSync.native(process.execPath), '-WorkerPath', workerPath],
  { cwd: dir, env: fixtureEnvironment(dir), timeout: 10000, windowsHide: true });
  const observation = JSON.parse(stdout);
  assert.ok(Array.isArray(observation.ownedChildren), 'Invalid owned-process observation');
  return observation;
}

async function runWatch({ hub, configPath, executable, runnerId, register, env }, options) {
  const { dir, pwsh, profile, signal, samples, record, finish } = options;
  await register(async (command, input) => {
    const pending = runFile(process.execPath, [cli, configPath, command], { cwd: dir, env, timeout: 25000, windowsHide: true });
    pending.child.stdin.end(input);
    return JSON.parse((await pending).stdout);
  });
  signal.throwIfAborted();
  const child = fork(cli, [configPath, 'watch'], { cwd: dir, env, execArgv: ['--import', watchControl],
    stdio: ['ignore', 'pipe', 'inherit', 'ipc'], windowsHide: true });
  const closed = new Promise(resolve => {
    child.on('error', error => { finish.error ??= error.message; });
    child.once('close', (code, signal) => resolve({ code, signal }));
  });
  const lines = createInterface({ input: child.stdout });
  const outcomes = lines[Symbol.asyncIterator]();
  const nextOutcome = async () => {
    const { value, done } = await outcomes.next();
    if (done) throw new Error('Runner output closed before the expected outcome');
    return JSON.parse(value);
  };
  const origin = performance.now();
  let runnerStart;
  try {
    record({ event: 'watch-started', pid: child.pid, runnerPath: process.execPath, workerPath: executable,
      startedUtc: new Date().toISOString() });
    for (let cycle = 1; cycle <= profile.warmup + profile.measured; cycle++) {
      signal.throwIfAborted();
      const workId = `stability-${cycle}`;
      const started = performance.now();
      hub.dispatch(runnerId, workId, arithmeticBrief);
      const result = { status: 'completed', answer: 42 };
      const outcome = await beforeDeadline(nextOutcome(), 25000, 'Synthetic assignment did not return within 25 seconds');
      assert.deepEqual(outcome, { state: 'returned', workId, result });
      const task = hub.inspect().tasks.find(task => task.workId === workId);
      assert.ok(Number.isSafeInteger(task?.startedAt), 'Missing Hub start receipt');
      assert.deepEqual(task.result, result);
      const jobMs = Math.round(performance.now() - started);
      const { startFileTime, privateBytes, ownedChildren } = await observe(pwsh, dir, child.pid, executable);
      assert.ok(/^\d+$/u.test(startFileTime) && Number.isSafeInteger(privateBytes) && privateBytes > 0, 'Invalid Runner counters');
      if (runnerStart === undefined) {
        runnerStart = startFileTime;
        record({ event: 'watch-identity', pid: child.pid, startFileTime });
      }
      assert.equal(startFileTime, runnerStart, 'Runner PID was reused');
      const sample = { cycle, elapsedMs: Math.round(performance.now() - origin), privateBytes, jobMs, ownedChildren };
      samples.push(sample);
      record({ event: 'sample', ...sample });
      if (ownedChildren.length) throw new Error('Owned worker still running after a returned result');
      if (cycle < profile.warmup + profile.measured) await sleep(profile.intervalMs, undefined, { signal });
    }
    child.send('stop', error => { if (error) finish.error ??= error.message; });
    assert.deepEqual(await beforeDeadline(nextOutcome(), 25000, 'Runner did not report a graceful stop'), { state: 'stopped' });
    assert.deepEqual(await beforeDeadline(closed, 5000, 'Runner did not exit after stopping'), { code: 0, signal: null });
    if (!finish.error) finish.status = 'stopped';
  } finally {
    try {
      if (child.exitCode === null && child.signalCode === null && child.pid) {
        if (child.connected) child.send('stop', () => {});
        try {
          await beforeDeadline(closed, 25000, 'Runner did not stop during recovery');
        } catch {
          child.kill();
          await beforeDeadline(closed, 5000, 'Owned Runner process did not exit');
        }
      }
    } finally {
      lines.close();
      finish.ownedChildren = (await observe(pwsh, dir, 0, executable)).ownedChildren;
    }
  }
}

async function main([mode, openssl, pwsh, evidence, ...extra]) {
  if (mode === '--help' && openssl === undefined) return console.log(usage);
  assert.ok(Object.hasOwn(profiles, mode) && !extra.length && [openssl, pwsh, evidence].every(path => path && isAbsolute(path)), usage);
  assert.ok(process.platform === 'win32' && process.versions.node.split('.')[0] === '26', 'Use Windows Node.js 26');
  const absolute = join(realpathSync.native(dirname(evidence)), basename(evidence));
  const repo = realpathSync.native(fileURLToPath(new URL('../../../', import.meta.url)));
  const fromRepo = relative(repo, absolute);
  assert.ok(fromRepo === '..' || fromRepo.startsWith(`..${sep}`) || isAbsolute(fromRepo), 'Evidence must be outside the repository');
  mkdirSync(absolute);
  const dir = join(absolute, 'fixture');
  const record = entry => appendFileSync(join(absolute, 'progress.jsonl'), JSON.stringify(entry) + '\n', { flush: true });
  const startedUtc = new Date().toISOString();
  const profile = profiles[mode];
  const samples = [];
  const finish = { status: 'error' };
  const controller = new AbortController();
  const stop = () => controller.abort();
  process.on('SIGINT', stop);
  try {
    record({ event: 'started', schemaVersion: 1, mode, profile, startedUtc, node: process.version });
    mkdirSync(dir);
    await withRunnerFixture(dir, openssl, { workerName: `codex-fixture-${randomUUID()}.exe` }, fixture =>
      runWatch(fixture, { dir, pwsh, profile, signal: controller.signal, samples, record, finish }));
    if (controller.signal.aborted) finish.status = 'interrupted';
    // Preserve the owned fixture when diagnosis is still required.
    if (finish.status === 'stopped' && !finish.ownedChildren.length) {
      assert.equal(realpathSync.native(dir), dir, 'Fixture directory identity changed');
      assert.ok(lstatSync(dir).isDirectory());
      rmSync(dir, { recursive: true });
    }
  } catch (error) {
    finish.status = controller.signal.aborted ? 'interrupted' : 'error';
    finish.error ??= error.message;
  } finally {
    process.off('SIGINT', stop);
  }
  const verdict = assessStability(mode, samples, finish);
  const durations = samples.slice(profile.warmup).map(sample => sample.jobMs).sort((a, b) => a - b);
  const report = { schemaVersion: 1, mode, profile, startedUtc, endedUtc: new Date().toISOString(),
    sampleCount: samples.length, postWarmupJobP95Ms: durations[Math.ceil(durations.length * 0.95) - 1] ?? null,
    finish, ...verdict };
  writeFileSync(join(absolute, 'result.json'), JSON.stringify(report, null, 2) + '\n', { flag: 'wx', flush: true });
  console.log(JSON.stringify(report));
  process.exitCode = stabilityExitCode(verdict);
}

main(process.argv.slice(2)).catch(error => {
  console.error(error.message);
  process.exitCode = 2;
});
