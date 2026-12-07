import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { openIntakeStore } from './intake-store.mjs';

const note = {
  actorId: 'owner', commandId: 'save-1', scopeId: 'inbox:personal',
  kind: 'self-note', text: '案内を一枚だけ直す', sourceRef: null,
};
const sharedText = {
  ...note, scopeId: 'class:fluid', kind: 'shared-text',
  text: '次回までに計算結果を提出', sourceRef: 'local:export-1',
};

function databasePath(t) {
  const directory = mkdtempSync(join(tmpdir(), 'hub-capture-'));
  t.after(() => rmSync(directory, { recursive: true }));
  return join(directory, 'intake.sqlite');
}

function capture(path, request) {
  const store = openIntakeStore(path);
  try {
    return store.capture(request);
  } finally {
    store.close();
  }
}

function counts(path) {
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    return { ...db.prepare(`SELECT
      (SELECT count(*) FROM intake_capture_candidate) AS candidates,
      (SELECT count(*) FROM intake_capture_receipt) AS receipts`).get() };
  } finally {
    db.close();
  }
}

function captureInProcess(path, request) {
  const moduleUrl = new URL('./intake-store.mjs', import.meta.url).href;
  const source = `
    import { openIntakeStore } from ${JSON.stringify(moduleUrl)};
    const store = openIntakeStore(${JSON.stringify(path)});
    try {
      console.log(JSON.stringify(store.capture(${JSON.stringify(request)})));
    } finally {
      store.close();
    }
  `;
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['--input-type=module', '-e', source], {
      stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true,
    });
    let stdout = '', stderr = '';
    child.stdout.setEncoding('utf8').on('data', chunk => { stdout += chunk; });
    child.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk; });
    child.once('error', reject);
    child.once('close', code => {
      if (code !== 0) reject(new Error(`capture process exited ${code}: ${stderr}`));
      else resolve(stdout);
    });
  }).then(JSON.parse);
}

test('intake store requires an absolute path', () => {
  assert.throws(() => openIntakeStore('intake.sqlite'), /absolute intake database path required/);
  assert.throws(() => openIntakeStore(':memory:'), /absolute intake database path required/);
});

test('a new process replays the saved note and rejects changed input for that command', async t => {
  const path = databasePath(t);
  const first = await captureInProcess(path, note);
  assert.deepEqual(await captureInProcess(path, note), first);
  assert.throws(() => capture(path, { ...note, text: '別の内容' }), {
    message: 'intake-command-conflict', status: 409,
  });
  assert.deepEqual(capture(path, note), first);
  assert.deepEqual(counts(path), { candidates: 1, receipts: 1 });
});

test('manual notes with identical text remain separate across actors and commands', t => {
  const path = databasePath(t);
  const otherActor = { ...note, actorId: 'other-owner' };
  const otherCommand = { ...note, commandId: 'save-2' };
  const requests = [note, otherActor, otherCommand];
  const saved = requests.map(request => capture(path, request));
  assert.equal(new Set(saved.map(item => item.candidate.candidateId)).size, 3);
  assert.deepEqual(requests.map(request => capture(path, request)), saved);
  assert.deepEqual(counts(path), { candidates: 3, receipts: 3 });
});

test('concurrent shared-text submissions use one candidate and a receipt per actor', async t => {
  const path = databasePath(t);
  const otherActor = { ...sharedText, actorId: 'importer', sourceRef: 'local:export-2' };
  const requests = [sharedText, sharedText, otherActor];
  const attempts = await Promise.allSettled(requests.map(request => captureInProcess(path, request)));
  const saved = attempts.map(attempt => {
    if (attempt.status === 'rejected') throw attempt.reason;
    return attempt.value;
  });
  assert.deepEqual(saved, [saved[0], saved[0], saved[0]]);
  assert.deepEqual(requests.map(request => capture(path, request)), saved);
  assert.equal(saved[0].candidate.excerpt, null);
  assert.equal(Object.hasOwn(saved[0].candidate, 'sourceRef'), false);
  assert.deepEqual(counts(path), { candidates: 1, receipts: 2 });
});

test('opening another ledger leaves its schema and application ID intact', t => {
  const path = databasePath(t);
  const db = new DatabaseSync(path);
  try {
    db.exec('CREATE TABLE existing_ledger (id INTEGER PRIMARY KEY)');
    assert.throws(() => openIntakeStore(path), /unexpected intake database/);
    assert.equal(db.prepare('PRAGMA application_id').get().application_id, 0);
    assert.deepEqual(db.prepare('SELECT name FROM sqlite_schema').all().map(row => row.name), ['existing_ledger']);
  } finally {
    db.close();
  }
});
