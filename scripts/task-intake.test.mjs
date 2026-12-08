import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { openIntakeStore } from '../apps/local-hub/intake-store.mjs';

const script = fileURLToPath(new URL('./task-intake.mjs', import.meta.url));
const note = '架空の案内を一枚だけ直す';

function cli(args, input) {
  const result = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', script, ...args], {
    input, encoding: 'utf8', timeout: 10_000, windowsHide: true,
  });
  if (result.error) throw result.error;
  assert.equal(result.signal, null);
  return { status: result.status, stdout: result.stdout, stderr: result.stderr };
}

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

test('task intake CLI accepts only the two fixed operations and rejects relative storage', () => {
  for (const args of [
    ['run', 'relative-path', 'synthetic'],
    ['capture', 'relative-path', 'synthetic', 'other-actor'],
    ['get', 'relative-path', 'a'.repeat(64), 'other-scope'],
  ]) {
    const result = cli(args, note);
    assert.equal(result.status, 2);
    assert.equal(result.stdout, '');
    assert.match(result.stderr, /^node scripts\/task-intake\.mjs capture /);
  }
  assert.deepEqual(cli(['capture', 'relative-path', 'synthetic'], note), {
    status: 1, stdout: '', stderr: 'intake-store-unavailable\n',
  });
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
});
