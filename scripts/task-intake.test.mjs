import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join, parse } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { openIntakeStore } from '../apps/local-hub/intake-store.mjs';

const script = fileURLToPath(new URL('./task-intake.mjs', import.meta.url));
const note = '架空の案内を一枚だけ直す';

// Restrict the command to the candidate implementation and its builtins.
// An import of the server, Runner, HTTP clients, or subprocess APIs fails the test.
const commandModules = [
  new URL('./task-intake.mjs', import.meta.url).href,
  ...['intake-cli', 'intake-core', 'intake-store'].map(name =>
    new URL(`../apps/local-hub/${name}.mjs`, import.meta.url).href),
  'node:crypto', 'node:fs', 'node:path', 'node:sqlite',
];
const restrictImports = 'data:text/javascript,' + encodeURIComponent(`
  import { registerHooks } from 'node:module';
  const allowed = new Set(${JSON.stringify(commandModules)});
  function unexpected(message) {
    process.stderr.write(message + '\\n');
    process.exit(97);
  }
  globalThis.fetch = () => unexpected('Unexpected intake network request');
  globalThis.WebSocket = class {
    constructor() { unexpected('Unexpected intake WebSocket'); }
  };
  registerHooks({
    resolve(specifier, context, nextResolve) {
      const result = nextResolve(specifier, context);
      if (!allowed.has(result.url)) unexpected('Unexpected intake dependency: ' + result.url);
      return result;
    },
  });
`);

function cli(args, input) {
  const result = spawnSync(process.execPath, [
    '--disable-warning=ExperimentalWarning', '--import', restrictImports, script, ...args,
  ], {
    input, encoding: 'utf8', timeout: 10_000, windowsHide: true,
  });
  if (result.error) throw result.error;
  assert.equal(result.signal, null);
  return { status: result.status, stdout: result.stdout, stderr: result.stderr };
}

test('the CommonJS launcher can load the command and handle its returned exit code', async () => {
  const previousExitCode = process.exitCode;
  const { runTaskIntake } = createRequire(import.meta.url)('../apps/local-hub/intake-cli.mjs');
  let errorOutput = '';
  const status = await runTaskIntake(['capture', 'private-directory', 'synthetic', note], {
    command: 'xpotato-hub.exe intake',
    stdin: {
      [Symbol.asyncIterator]() { assert.fail('extra arguments must be rejected before reading stdin'); },
    },
    stdout: { write() { assert.fail('unexpected output'); } },
    stderr: { write(chunk) { errorOutput += chunk; } },
  });
  assert.equal(status, 2);
  assert.equal(errorOutput,
    'xpotato-hub.exe intake capture PRIVATE_DIR COMMAND_ID | get PRIVATE_DIR CANDIDATE_ID | list PRIVATE_DIR [AFTER_ID] | prepare PRIVATE_DIR CANDIDATE_ID EXPECTED_VERSION | formalize PRIVATE_DIR CANDIDATE_ID EXPECTED_VERSION\n');
  assert.equal(process.exitCode, previousExitCode);
});

test('task intake CLI rejects malformed input before opening a database', () => {
  for (const input of ['', ' \n', 'line1\nline2\n', 'note\n\n', 'a\0b', 'あ'.repeat(167), Buffer.from([0xff])]) {
    assert.deepEqual(cli(['capture', 'relative-path', 'synthetic'], input), {
      status: 2, stdout: '', stderr: 'invalid-intake-capture\n',
    });
  }
  assert.deepEqual(cli(['capture', 'relative-path', 'invalid command'], note), {
    status: 2, stdout: '', stderr: 'invalid-intake-capture\n',
  });
  assert.deepEqual(cli(['get', 'relative-path', '../not-an-id']), {
    status: 2, stdout: '', stderr: 'invalid-intake-lookup\n',
  });
});

test('task intake CLI accepts only fixed operations and rejects relative storage', () => {
  for (const args of [
    ['run', 'relative-path', 'synthetic'],
    ['capture', 'relative-path', 'synthetic', 'other-actor'],
    ['get', 'relative-path', 'a'.repeat(64), 'other-scope'],
    ['list'],
    ['list', 'relative-path', 'other-scope'],
    ['list', 'relative-path', '100'],
    ['list', 'relative-path', ''],
    ['list', 'relative-path', 'A'.repeat(64)],
    ['list', 'relative-path', 'a'.repeat(63)],
    ['list', 'relative-path', 'a'.repeat(64), '100'],
  ]) {
    const result = cli(args, note);
    assert.equal(result.status, 2);
    assert.equal(result.stdout, '');
    assert.match(result.stderr, /^node scripts\/task-intake\.mjs capture /);
  }
  assert.deepEqual(cli(['capture', 'relative-path', 'synthetic'], note), {
    status: 1, stdout: '', stderr: 'intake-store-unavailable\n',
  });
  assert.deepEqual(cli(['list', 'relative-path']), {
    status: 1, stdout: '', stderr: 'intake-store-unavailable\n',
  });
});

test('task intake CLI refuses a volume root as the owner inbox', () => {
  const root = parse(script).root;
  const unavailable = { status: 1, stdout: '', stderr: 'intake-store-unavailable\n' };
  assert.deepEqual(cli(['capture', root, 'synthetic'], note), unavailable);
  assert.deepEqual(cli(['get', root, 'a'.repeat(64)]), unavailable);
  assert.deepEqual(cli(['list', root]), unavailable);
});

test('task intake CLI replays across processes and reads only the personal owner note', t => {
  const directory = mkdtempSync(join(tmpdir(), 'hub-task-intake-'));
  t.after(() => rmSync(directory, { recursive: true }));
  const database = join(directory, 'intake.sqlite');
  const notFound = { status: 1, stdout: '', stderr: 'intake-candidate-not-found\n' };
  assert.deepEqual(cli(['get', directory, 'a'.repeat(64)]), notFound);
  assert.equal(existsSync(database), false);

  const args = ['capture', directory, 'synthetic-1'];
  const first = cli(args, note + '\r\n');
  assert.equal(first.status, 0, first.stderr);
  const { candidate } = JSON.parse(first.stdout);
  assert.equal(candidate.kind, 'self-note');
  assert.equal(candidate.scopeId, 'inbox:personal');
  assert.equal(candidate.excerpt, note);
  assert.deepEqual(cli(args, note), first);
  assert.deepEqual(cli(['get', directory, candidate.candidateId]), first);
  assert.deepEqual(cli(args, '架空の別件'), { status: 1, stdout: '', stderr: 'intake-command-conflict\n' });
  assert.deepEqual(cli(['get', directory, candidate.candidateId]), first);
  assert.deepEqual(readdirSync(directory), ['intake.sqlite']);
  const db = new DatabaseSync(database, { readOnly: true });
  try {
    assert.deepEqual(db.prepare("SELECT name FROM sqlite_schema WHERE type = 'table' ORDER BY name").all()
      .map(row => row.name), ['intake_capture_candidate', 'intake_capture_receipt']);
    assert.equal(db.prepare('SELECT count(*) AS count FROM intake_capture_candidate').get().count, 1);
    assert.equal(db.prepare('SELECT count(*) AS count FROM intake_capture_receipt').get().count, 1);
  } finally {
    db.close();
  }

  const store = openIntakeStore(database);
  let hiddenIds;
  try {
    const request = {
      actorId: 'local-owner', commandId: 'hidden', scopeId: 'inbox:personal',
      kind: 'self-note', text: note, sourceRef: null,
    };
    hiddenIds = [
      { actorId: 'other-actor' },
      { commandId: 'other-scope', scopeId: 'class:synthetic' },
      { commandId: 'shared-text', kind: 'shared-text', sourceRef: 'synthetic:reference' },
    ].map(change => store.capture({ ...request, ...change }).candidate.candidateId);
  } finally {
    store.close();
  }
  for (const id of hiddenIds) assert.deepEqual(cli(['get', directory, id]), notFound);
  assert.deepEqual(cli(['list', directory]), {
    status: 0,
    stdout: JSON.stringify({ candidateIds: [candidate.candidateId], nextCursor: null }) + '\n',
    stderr: '',
  });
});

test('task intake list leaves missing, empty and unknown databases untouched', t => {
  const directory = mkdtempSync(join(tmpdir(), 'hub-task-intake-'));
  t.after(() => rmSync(directory, { recursive: true }));
  const database = join(directory, 'intake.sqlite');
  const unavailable = { status: 1, stdout: '', stderr: 'intake-store-unavailable\n' };
  assert.deepEqual(cli(['list', directory]), unavailable);
  assert.deepEqual(readdirSync(directory), []);

  writeFileSync(database, '', { mode: 0o600 });
  assert.deepEqual(cli(['list', directory]), unavailable);
  assert.equal(readFileSync(database).length, 0);

  const db = new DatabaseSync(database);
  try {
    db.exec('CREATE TABLE unrelated (id INTEGER PRIMARY KEY)');
  } finally {
    db.close();
  }
  const original = readFileSync(database);
  assert.deepEqual(cli(['list', directory]), unavailable);
  assert.deepEqual(readFileSync(database), original);
  assert.deepEqual(readdirSync(directory), ['intake.sqlite']);
});

test('task intake list paginates IDs in ascending order', t => {
  const directory = mkdtempSync(join(tmpdir(), 'hub-task-intake-'));
  t.after(() => rmSync(directory, { recursive: true }));
  const database = join(directory, 'intake.sqlite');
  openIntakeStore(database).close();
  assert.deepEqual(cli(['list', directory]), {
    status: 0, stdout: '{"candidateIds":[],"nextCursor":null}\n', stderr: '',
  });

  const store = openIntakeStore(database);
  let candidateIds;
  try {
    candidateIds = Array.from({ length: 105 }, (_, index) => store.capture({
      actorId: 'local-owner', scopeId: 'inbox:personal', commandId: `bounded-${index}`,
      kind: 'self-note', text: note, sourceRef: null,
    }).candidate.candidateId);
  } finally {
    store.close();
  }
  candidateIds.sort();
  const nextCursor = candidateIds[99];
  assert.deepEqual(cli(['list', directory]), {
    status: 0,
    stdout: JSON.stringify({ candidateIds: candidateIds.slice(0, 100), nextCursor }) + '\n',
    stderr: '',
  });
  assert.deepEqual(cli(['list', directory, nextCursor]), {
    status: 0,
    stdout: JSON.stringify({ candidateIds: candidateIds.slice(100), nextCursor: null }) + '\n',
    stderr: '',
  });
  assert.deepEqual(cli(['list', directory, candidateIds.at(-1)]), {
    status: 0, stdout: '{"candidateIds":[],"nextCursor":null}\n', stderr: '',
  });
});
