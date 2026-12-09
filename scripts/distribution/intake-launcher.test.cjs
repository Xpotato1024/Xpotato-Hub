'use strict';

const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { runInNewContext } = require('node:vm');

test('SEA intake loads the fixed CLI and forwards its exit status', async () => {
  const work = path.join(os.tmpdir(), 'synthetic-intake-sea');
  const assets = [
    'apps/local-hub/intake-cli.mjs',
    'apps/local-hub/intake-core.mjs',
    'apps/local-hub/intake-store.mjs',
  ];
  const entry = path.join(work, assets[0]);
  const args = ['list', path.join(work, 'private'), 'synthetic-cursor'];
  const fakeProcess = { argv: ['xpotato-hub.exe', 'launcher.cjs', 'intake', ...args] };
  const extracted = [];
  const removed = [];
  const errors = [];
  const modules = {
    'node:fs': {
      mkdtempSync: () => work,
      mkdirSync() {},
      writeFileSync: filename => extracted.push(filename),
      rmSync: filename => removed.push(filename),
    },
    'node:module': {
      createRequire(filename) {
        assert.equal(filename, entry);
        return specifier => {
          assert.equal(specifier, entry);
          return {
            async runTaskIntake(forwardedArgs, options) {
              assert.deepEqual(Array.from(forwardedArgs), args);
              assert.equal(options.command, 'xpotato-hub.exe intake');
              return 7;
            },
          };
        };
      },
    },
    'node:os': os,
    'node:path': path,
    'node:sea': { isSea: () => true, getAsset: name => Buffer.from(name) },
  };

  await runInNewContext(readFileSync(path.join(__dirname, 'launcher.cjs'), 'utf8'), {
    AbortController,
    Buffer,
    console: { error: message => errors.push(message) },
    process: fakeProcess,
    require(name) {
      assert.ok(Object.hasOwn(modules, name));
      return modules[name];
    },
  });

  assert.deepEqual(errors, []);
  assert.equal(fakeProcess.exitCode, 7);
  assert.deepEqual(extracted, assets.map(name => path.join(work, name)));
  assert.deepEqual(removed, [work]);
});
