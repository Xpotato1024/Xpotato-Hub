import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const directory = fileURLToPath(new URL('.', import.meta.url));

test('framework x64 descriptor builder and exact verifier', { skip: process.platform !== 'win32' }, () => {
  const work = mkdtempSync(join(tmpdir(), 'service-layout-'));
  try {
    const compiler = join(process.env.WINDIR, 'Microsoft.NET', 'Framework64', 'v4.0.30319', 'csc.exe');
    const executable = join(work, 'ServiceLayout.test.exe');
    const compile = spawnSync(compiler, ['/nologo', '/platform:x64', '/out:' + executable,
      join(directory, 'ServiceLayout.cs'), join(directory, 'ServiceLayout.test.cs')], { encoding: 'utf8', env: { ...process.env, TEMP: work, TMP: work } });
    assert.equal(compile.status, 0, compile.error?.message || compile.stdout + compile.stderr);
    const run = spawnSync(executable, [], { encoding: 'utf8', env: { ...process.env, TEMP: work, TMP: work } });
    assert.equal(run.status, 0, run.error?.message || run.stdout + run.stderr);
    assert.match(run.stdout, /33 checks passed/);
  } finally {
    rmSync(work, { recursive: true });
  }
});
