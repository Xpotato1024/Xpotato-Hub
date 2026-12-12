'use strict';
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { readFileSync } = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');
const { runInNewContext } = require('node:vm');

const source = readFileSync(path.join(__dirname, 'launcher.cjs'), 'utf8');

function launch(args) {
  const stdin = new EventEmitter();
  stdin.resume = () => { stdin.resumed = true; };
  stdin.pause = () => { stdin.paused = true; };
  const proc = new EventEmitter();
  proc.argv = ['hub', 'launcher', ...args];
  proc.platform = 'win32';
  proc.stdin = stdin;
  proc.env = {};
  const errors = [];
  const logs = [];
  const requestedAssets = [];
  let signal;
  let finish;
  const closed = new Promise(resolve => { finish = resolve; });
  const modules = {
    'node:sea': { isSea: () => true, getAssetKeys: () => [], getAsset: name => {
      requestedAssets.push(name);
      throw new Error('missing asset');
    } },
    'node:fs': { mkdtempSync: () => 'synthetic-work', rmSync() {}, realpathSync: x => x,
      statSync: () => ({ isFile: () => true }) },
    'node:module': { createRequire: () => name => {
      if (name === './server.mjs') return { loadLocalReviewOptions: async () => ({}), loadProjectVisibilityOptions: () => ({}) };
      if (name === './storage/store.mjs') return { loadData: async () => {} };
      if (name === './local-runtime.mjs') return { startLocalHubRuntime: async options => {
        signal = options.signal;
        signal.addEventListener('abort', finish, { once: true });
        return { viewer: { address: () => ({ port: 4317 }) }, closed };
      } };
      throw new Error('unexpected module');
    } },
  };
  const done = runInNewContext(source, { AbortController, Buffer, process: proc,
    console: { error: value => errors.push(value), log: value => logs.push(value) },
    require: name => modules[name] || require(name) });
  return { stdin, proc, errors, logs, requestedAssets, done, finish, get signal() { return signal; } };
}

async function started(run) {
  for (let i = 0; i < 20 && !run.signal; i++) await Promise.resolve();
  assert.ok(run.signal);
}

test('explicit stdin close aborts the running hub and removes listeners', async () => {
  const run = launch(['--data', 'synthetic.json', '--stop-on-stdin-close']);
  await started(run);
  assert.equal(run.stdin.resumed, true);
  run.stdin.emit('end');
  await run.done;
  assert.equal(run.signal.aborted, true);
  assert.equal(run.stdin.listenerCount('close'), 0);
  assert.equal(run.stdin.listenerCount('error'), 0);
  assert.equal(run.stdin.paused, true);
  assert.deepEqual(run.errors, []);
});

test('explicit stdin opt-in attempts the embedded adapter and a missing asset yields ordinary readiness', async () => {
  const run = launch(['--data', 'synthetic.json', '--stop-on-stdin-close']);
  await started(run);
  run.stdin.emit('end');
  await run.done;
  assert.deepEqual(run.requestedAssets, ['windows/hub-service-proof.cjs']);
  assert.deepEqual(run.logs, ['Xpotato Hub: http://127.0.0.1:4317/project/']);
});

test('ordinary stdin EOF does not stop the hub', async () => {
  const run = launch(['--data', 'synthetic.json']);
  await started(run);
  run.stdin.emit('end');
  assert.equal(run.signal.aborted, false);
  assert.equal(run.stdin.resumed, undefined);
  assert.deepEqual(run.requestedAssets, []);
  run.finish();
  await run.done;
});

test('close and stream error also request shutdown', async () => {
  for (const event of ['close', 'error']) {
    const run = launch(['--stop-on-stdin-close', '--data', 'synthetic.json']);
    await started(run);
    run.stdin.emit(event, new Error('synthetic'));
    await run.done;
    assert.equal(run.signal.aborted, true);
  }
});

test('rejects duplicate flag, values, missing values and extra arguments', async () => {
  for (const args of [
    ['--data', 'x', '--stop-on-stdin-close', '--stop-on-stdin-close'],
    ['--data', 'x', '--stop-on-stdin-close', 'false'],
    ['--data', '--stop-on-stdin-close'],
    ['--data', 'x', '--stop-on-stdin-close', 'extra'],
    ['--data', 'x', '--port'],
  ]) {
    const run = launch(args);
    await run.done;
    assert.equal(run.proc.exitCode, 1, args.join(' '));
    assert.equal(run.stdin.resumed, undefined);
  }
});
