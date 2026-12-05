import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import test from 'node:test';

const exe = process.platform === 'win32' && process.env.HUB_SEA_TEST_EXE;
const data = process.env.HUB_SEA_TEST_DATA;

function withTemp(run) {
  const work = mkdtempSync(join(tmpdir(), 'hub-sea-test-'));
  const env = { ...process.env, TMP: work, TEMP: work };
  return Promise.resolve().then(() => run(work, env)).finally(() => {
    rmSync(work, { recursive: true, force: true });
  });
}

test('SEA executable requires an explicit existing data file and redacts errors', { skip: !exe }, () => withTemp((work, env) => {
  const run = args => spawnSync(resolve(exe), args, { env, encoding: 'utf8', timeout: 10_000 });
  const help = run(['--help']);
  assert.equal(help.status, 0);
  assert.match(help.stdout, /--data.*--port/);
  assert.equal(run([]).status, 1);
  const missing = run(['--data', join(work, 'private-file.json'), '--port', '0']);
  assert.equal(missing.status, 1);
  assert.match(missing.stderr, /must exist/);
  assert.doesNotMatch(missing.stdout + missing.stderr, /private-file/);
}));

test('SEA executable serves the embedded UI and explicit data over IPv4 loopback', { skip: !exe || !data }, () => withTemp(async (work, env) => {
  const child = spawn(resolve(exe), ['--data', resolve(data), '--port', '0'], {
    cwd: work, env, stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true,
  });
  const closed = new Promise(resolveClose => child.once('close', resolveClose));
  const output = createInterface({ input: child.stdout });
  try {
    const [line] = await Promise.race([
      once(output, 'line', { signal: AbortSignal.timeout(10_000) }),
      once(child, 'exit').then(([code]) => { throw new Error(`Executable exited before readiness (${code}).`); }),
    ]);
    assert.match(line, /^Task desk: http:\/\/127\.0\.0\.1:\d+$/);
    const base = line.slice('Task desk: '.length);
    for (const path of ['/', '/app.mjs', '/model.mjs', '/style.css', '/api/tasks']) {
      const response = await fetch(base + path, { signal: AbortSignal.timeout(5_000) });
      assert.equal(response.status, 200, path);
      if (path === '/api/tasks') assert.ok(Array.isArray((await response.json()).tasks));
      else assert.ok((await response.text()).length > 0, path);
    }
  } finally {
    output.close();
    if (child.pid && child.exitCode === null && child.signalCode === null) child.kill();
    await closed;
  }
}));
