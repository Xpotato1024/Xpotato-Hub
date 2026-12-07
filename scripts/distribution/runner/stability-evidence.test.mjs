import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { assessStability, profiles, stabilityExitCode } from './stability-evidence.mjs';
import { watchControl } from './stability-watch-control.mjs';

const MiB = 1024 ** 2;
const stopped = { status: 'stopped', ownedChildren: [] };
const entry = fileURLToPath(new URL('./qualify-stability.mjs', import.meta.url));

function series(mode, bytes = () => 70 * MiB) {
  const { intervalMs, warmup, measured } = profiles[mode];
  return Array.from({ length: warmup + measured }, (_, index) => ({
    cycle: index + 1, elapsedMs: index * intervalMs, privateBytes: bytes(index), jobMs: 100, ownedChildren: [],
  }));
}

test('warmup and bounded steady-state jitter do not count as sustained growth', () => {
  const verdict = assessStability('soak', series('soak', i => i < 10 ? (40 + i * 6) * MiB : (70 + i % 2) * MiB), stopped);
  assert.equal(verdict.status, 'no-sustained-growth-observed');
  assert.deepEqual(verdict.growth.mediansPrivateBytes, Array(3).fill(70.5 * MiB));
  assert.equal(stabilityExitCode(verdict), 0);
});

test('steady growth across both transitions is detected independently of 50 MiB', () => {
  const verdict = assessStability('soak', series('soak', i => (20 + i / 8) * MiB), stopped);
  assert.equal(verdict.status, 'sustained-growth-observed');
  assert.equal(verdict.growth.sustained, true);
  assert.equal(stabilityExitCode(verdict), 3);
});

test('a single plateau shift does not match the sustained trend rule', () => {
  const verdict = assessStability('soak', series('soak', i => (i < 50 ? 60 : 90) * MiB), stopped);
  assert.equal(verdict.growth.sustained, false);
});

test('missing, degenerate, reordered and compressed samples cannot qualify', () => {
  for (const alter of [samples => samples.pop(), samples => { samples[11].privateBytes = null; },
    samples => { samples[11].cycle = samples[10].cycle; }, samples => { samples[11].elapsedMs = samples[10].elapsedMs; },
    samples => { samples[11].elapsedMs += 40000; }, samples => samples.forEach((s, i) => { s.elapsedMs = i; }),
    samples => { delete samples[11].ownedChildren; }]) {
    const samples = series('soak');
    alter(samples);
    const verdict = assessStability('soak', samples, stopped);
    assert.equal(verdict.status, 'incomplete');
    assert.equal(verdict.growth, null);
    assert.equal(stabilityExitCode(verdict), 2);
  }
});

test('finish requires graceful stop and a final owned-worker observation', () => {
  const samples = series('soak');
  for (const finish of [undefined, { status: 'stopped' }, { status: 'error', ownedChildren: [] },
    { status: 'interrupted', ownedChildren: [] }]) {
    assert.equal(assessStability('soak', samples, finish).status, 'incomplete');
  }
});

test(' an owned worker after a job or shutdown remains a finding with incomplete measurement'.trim(), () => {
  const samples = series('soak');
  for (const [observed, finish] of [[samples, { ...stopped, ownedChildren: [321] }],
    [[{ ...samples[0], ownedChildren: [123] }], { status: 'error' }]]) {
    const verdict = assessStability('soak', observed, finish);
    assert.equal(verdict.status, 'orphan-observed');
    assert.equal(verdict.growth, null);
    assert.equal(stabilityExitCode(verdict), 3);
  }
});

test('a completed smoke never issues a growth verdict', () => {
  const verdict = assessStability('smoke', series('smoke', i => (70 + i * 8) * MiB), stopped);
  assert.equal(verdict.status, 'smoke-completed');
  assert.equal(verdict.growth, null);
  assert.equal(stabilityExitCode(verdict), 0);
});

test('operator entry point prints help and rejects invalid mode or relative evidence', () => {
  const run = (...args) => spawnSync(process.execPath, [entry, ...args], { encoding: 'utf8', timeout: 10000 });
  assert.equal(run('--help').status, 0);
  assert.match(run('--help').stdout, /<smoke\|soak>/u);
  const invalid = run('repeat', process.execPath, process.execPath, 'relative');
  assert.equal(invalid.status, 2);
  assert.match(invalid.stderr, /Usage: node qualify-stability/u);
  assert.equal(run('soak', process.execPath, process.execPath, 'relative').status, 2);
});

function startControlledChild(t) {
  const child = spawn(process.execPath, ['--import', watchControl, '--eval', `
    const keepAlive = setInterval(() => {}, 1000);
    process.on('SIGINT', () => { clearInterval(keepAlive); if (process.connected) process.send('stopped'); });
    process.send('ready');
  `], { stdio: ['ignore', 'ignore', 'inherit', 'ipc'] });
  t.after(() => { if (child.exitCode === null && child.signalCode === null) child.kill(); });
  return child;
}

test('isolated watch control exercises a graceful exit over real Node IPC', { timeout: 10000 }, async t => {
  const child = startControlledChild(t);
  const closed = once(child, 'close');
  const [ready] = await once(child, 'message');
  assert.equal(ready, 'ready');
  const stopped = once(child, 'message');
  child.send('stop');
  const [outcome] = await stopped;
  assert.equal(outcome, 'stopped');
  assert.deepEqual(await closed, [0, null]);
});

test('isolated watch control stops if the supervisor disconnects', { timeout: 10000 }, async t => {
  const child = startControlledChild(t);
  const exited = once(child, 'exit');
  const [ready] = await once(child, 'message');
  assert.equal(ready, 'ready');
  child.disconnect();
  assert.deepEqual(await exited, [0, null]);
});
