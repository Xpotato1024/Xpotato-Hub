import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const directory = fileURLToPath(new URL('.', import.meta.url));

test('private service directory owner and DACL verification', { skip: process.platform !== 'win32' }, () => {
  const work = mkdtempSync(join(tmpdir(), 'service-layout-authority-'));
  try {
    const compiler = join(process.env.WINDIR, 'Microsoft.NET', 'Framework64', 'v4.0.30319', 'csc.exe');
    const executable = join(work, 'ServiceLayout.authority.test.exe');
    const options = { cwd: work, encoding: 'utf8', env: { ...process.env, TEMP: work, TMP: work } };
    const compile = spawnSync(compiler, ['/nologo', '/platform:x64', '/out:' + executable,
      join(directory, 'ServiceLayout.cs'), join(directory, 'ServiceLayout.authority.test.cs')], options);
    assert.equal(compile.status, 0, compile.error?.message || compile.stdout + compile.stderr);
    const run = spawnSync(executable, [], options);
    assert.equal(run.status, 0, run.error?.message ||
      `Authority checks exited with status ${run.status}, signal ${run.signal}\n${run.stdout}${run.stderr}`);
    assert.match(run.stdout, /^84 checks passed\s*$/);
  } finally {
    rmSync(work, { recursive: true });
  }
});
