import { test } from 'node:test';
import { isAbsolute } from 'node:path';
import { accessSync, constants, statSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import assert from 'node:assert/strict';

test('pinned proof tools are executable and identify themselves', () => {
  for (const [name, args, version] of [
    ['HUB_GIT_TEST_EXE', ['--no-lazy-fetch', '--version'], /^git version \S/m],
    ['HUB_PILOT_OPENSSL', ['version'], /^OpenSSL \S/m],
  ]) {
    const exe = process.env[name];
    try {
      assert.ok(exe && isAbsolute(exe));
      assert.ok(statSync(exe).isFile());
      accessSync(exe, constants.X_OK);
      const result = spawnSync(exe, args, { encoding: 'utf8', shell: false, timeout: 5000 });
      assert.ok(!result.error && result.status === 0 && version.test(result.stdout));
    } catch {
      assert.fail(`Required pinned proof tool ${name} is unavailable or unsupported`);
    }
  }
});
