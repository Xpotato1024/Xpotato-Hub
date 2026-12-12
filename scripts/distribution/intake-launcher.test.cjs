'use strict';

const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const { existsSync, mkdtempSync, readFileSync, rmSync } = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { Readable } = require('node:stream');
const { test } = require('node:test');
const { runInNewContext } = require('node:vm');

for (const { command, handler, args, assets } of [
  {
    command: 'intake', handler: 'runTaskIntake',
    args: ['prepare', 'synthetic-private-directory', 'a'.repeat(64), '0'],
    assets: ['apps/local-hub/intake-cli.mjs', 'apps/local-hub/intake-core.mjs', 'apps/local-hub/intake-store.mjs'],
  },
  {
    command: 'inspect-backup', handler: 'runInspectBackup', args: ['synthetic-workspace'],
    assets: ['packages/hub-backup/inspect-cli.mjs', 'packages/hub-backup/index.mjs'],
  },
  {
    command: 'list-ci-repair-candidates', handler: 'runCiRepairCandidates', args: ['synthetic.sqlite', '3'],
    assets: ['apps/local-hub/ci-repair-candidates-cli.mjs', 'apps/local-hub/ci-repair-candidates-db.mjs'],
  },
]) test(`SEA ${command} loads only its fixed CLI and forwards its exit status`, async () => {
  const work = path.join(os.tmpdir(), 'synthetic-sea');
  const entry = path.join(work, assets[0]);
  const fakeProcess = { platform: 'win32', argv: ['xpotato-hub.exe', 'launcher.cjs', command, ...args] };
  const extracted = [];
  const removed = [];
  const errors = [];
  const assetRequests = [];
  const unexpectedCalls = [];
  const modules = {
    'node:fs': {
      mkdtempSync: () => work,
      mkdirSync() {},
      writeFileSync: filename => extracted.push(filename),
      rmSync: filename => removed.push(filename),
      openSync: filename => { unexpectedCalls.push(['openSync', filename]); throw new Error('unexpected open'); },
    },
    'node:module': {
      createRequire(filename) {
        assert.equal(filename, entry);
        return specifier => {
          assert.equal(specifier, entry);
          return {
            [handler](forwardedArgs, options) {
              assert.deepEqual(Array.from(forwardedArgs), args);
              assert.equal(options.command, `xpotato-hub.exe ${command}`);
              return command === 'list-ci-repair-candidates' ? 7 : Promise.resolve(7);
            },
          };
        };
      },
    },
    'node:os': os,
    'node:path': path,
    'node:sea': {
      isSea: () => true,
      getAsset: name => { assetRequests.push(name); return Buffer.from(name); },
      getAssetKeys: () => { unexpectedCalls.push(['getAssetKeys']); throw new Error('unexpected asset enumeration'); },
    },
    'node:vm': {
      compileFunction: () => { unexpectedCalls.push(['compileFunction']); throw new Error('unexpected verifier'); },
    },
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
  assert.deepEqual(assetRequests, assets);
  assert.deepEqual(unexpectedCalls, []);
  assert.deepEqual(extracted, assets.map(name => path.join(work, name)));
  assert.deepEqual(removed, [work]);
});

test('SEA help lists the command syntax', async () => {
  const output = [];
  await runInNewContext(readFileSync(path.join(__dirname, 'launcher.cjs'), 'utf8'), {
    console: { log: line => output.push(line) },
    process: { argv: ['xpotato-hub.exe', 'launcher.cjs', '--help'] },
    require(name) {
      return name === 'node:sea' ? {} : require(name);
    },
  });
  assert.deepEqual(output, [[
    'Usage: xpotato-hub.exe --data <existing JSON file> [--port <0 or 1024-65535>] [--device-profiles <absolute local JSON file>]',
    '       xpotato-hub.exe init --data <absolute new JSON file>',
    '       xpotato-hub.exe recover-snapshot --from <absolute local backup path>',
    '       xpotato-hub.exe inspect-backup WORKSPACE_ID',
    '       xpotato-hub.exe list-ci-repair-candidates <database-path> [limit (1-100)]',
    '       xpotato-hub.exe intake capture PRIVATE_DIR COMMAND_ID | get PRIVATE_DIR CANDIDATE_ID | list PRIVATE_DIR [AFTER_ID] | prepare PRIVATE_DIR CANDIDATE_ID EXPECTED_VERSION | formalize PRIVATE_DIR CANDIDATE_ID EXPECTED_VERSION',
  ].join('\n')]);
});

test('source intake saves only owned self-note drafts and checks their versions', async t => {
  const { runTaskIntake } = await import('../../apps/local-hub/intake-cli.mjs');
  const directory = mkdtempSync(path.join(os.tmpdir(), 'hub-intake-test-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const database = path.join(directory, 'intake.sqlite');

  async function invoke(args, input = '') {
    let stdout = '';
    let stderr = '';
    const code = await runTaskIntake(args, {
      command: 'node scripts/task-intake.mjs',
      stdin: Readable.from([Buffer.from(input)]),
      stdout: { write: text => { stdout += text; } },
      stderr: { write: text => { stderr += text; } },
    });
    return { code, stdout, stderr };
  }

  assert.deepEqual(await invoke([]), {
    code: 2, stdout: '',
    stderr: 'node scripts/task-intake.mjs capture PRIVATE_DIR COMMAND_ID | get PRIVATE_DIR CANDIDATE_ID | list PRIVATE_DIR [AFTER_ID] | prepare PRIVATE_DIR CANDIDATE_ID EXPECTED_VERSION | formalize PRIVATE_DIR CANDIDATE_ID EXPECTED_VERSION\n',
  });
  const nonexistent = 'a'.repeat(64);
  assert.deepEqual(await invoke(['prepare', directory, nonexistent, '0'], '{}'), {
    code: 1, stdout: '', stderr: 'intake-candidate-not-found\n',
  });
  assert.equal(existsSync(database), false);

  const note = 'Synthetic captured note';
  const captured = await invoke(['capture', directory, 'fixture'], note);
  assert.equal(captured.code, 0, captured.stderr);
  const { candidateId } = JSON.parse(captured.stdout).candidate;
  assert.deepEqual(await invoke(['get', directory, candidateId]), captured);
  const prepare = (version, text) => invoke(['prepare', directory, candidateId, version], text);
  assert.deepEqual(await prepare('1', '{}'), {
    code: 1, stdout: '', stderr: 'intake-draft-version-conflict 0\n',
  });
  const partial = { title: 'Sample guide' };
  const first = await prepare('0', JSON.stringify(partial));
  assert.equal(first.code, 0, first.stderr);
  assert.deepEqual(JSON.parse(first.stdout), {
    preview: partial, missingFields: ['project', 'owner', 'nextAction'], version: 1,
  });
  assert.deepEqual(await prepare('0', '{}'), {
    code: 1, stdout: '', stderr: 'intake-draft-version-conflict 1\n',
  });

  for (const invalid of [Buffer.from([0xff]), '{"status":"Done"}', '{"deadline":"2026-12-10"}',
    ' '.repeat(4097), '{"title":" "}', JSON.stringify({ title: '項'.repeat(167) }),
  ]) {
    assert.deepEqual(await prepare('1', invalid), {
      code: 2, stdout: '', stderr: 'invalid-intake-draft\n',
    });
  }
  const preview = { project: 'Sample', title: 'Guide revision', owner: 'Sample owner', nextAction: 'Review the guide' };
  const second = await prepare('1', JSON.stringify(preview));
  assert.equal(second.code, 0, second.stderr);
  assert.deepEqual(JSON.parse(second.stdout), { preview, missingFields: [], version: 2 });
  const reopened = spawnSync(process.execPath, [
    path.join(__dirname, '..', 'task-intake.mjs'), 'get', directory, candidateId,
  ], { encoding: 'utf8' });
  assert.ifError(reopened.error);
  assert.equal(reopened.status, 0, reopened.stderr);
  assert.deepEqual(JSON.parse(reopened.stdout), {
    ...JSON.parse(captured.stdout), draft: { preview, missingFields: [], version: 2 },
  });

  const { lookupIntakeSelfNote, openIntakeStore } = await import('../../apps/local-hub/intake-store.mjs');
  assert.equal(lookupIntakeSelfNote(database, {
    actorId: 'local-owner', scopeId: 'inbox:other', candidateId,
  }), null);
  assert.equal(lookupIntakeSelfNote(database, {
    actorId: 'another-owner', scopeId: 'inbox:personal', candidateId,
  }), null);
  const store = openIntakeStore(database);
  const fixture = { actorId: 'another-owner', scopeId: 'inbox:personal', commandId: 'fixture', text: note };
  let foreignId;
  let sharedId;
  try {
    foreignId = store.capture({ ...fixture, kind: 'self-note', sourceRef: null }).candidate.candidateId;
    sharedId = store.capture({
      ...fixture, actorId: 'local-owner', commandId: 'shared-fixture', kind: 'shared-text', sourceRef: 'sample',
    }).candidate.candidateId;
  } finally {
    store.close();
  }
  for (const id of [foreignId, sharedId]) {
    assert.deepEqual(await invoke(['prepare', directory, id, '0'], '{}'), {
      code: 1, stdout: '', stderr: 'intake-candidate-not-found\n',
    });
  }

  const db = new DatabaseSync(database, { readOnly: true });
  try {
    const rows = db.prepare('SELECT version, draft FROM intake_self_note_draft').all();
    assert.deepEqual(rows.map(({ version, draft }) => [version, JSON.parse(draft)]), [[2, preview]]);
  } finally {
    db.close();
  }
});
