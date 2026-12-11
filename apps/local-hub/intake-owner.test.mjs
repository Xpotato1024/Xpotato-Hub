import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { PassThrough, Readable } from 'node:stream';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { runTaskIntake } from './intake-cli.mjs';
import { writeData } from './storage/store.mjs';

const draft = { project: 'Project', title: 'Title', owner: 'Owner', nextAction: 'Review' };
const root = realpathSync(tmpdir());

async function invoke(anchorPath, args, body, onPrompt) {
  const stdin = body === undefined ? new PassThrough() : Readable.from([Buffer.from(body)]);
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  let out = '';
  let err = '';
  let prompted = false;
  stdin.isTTY = stdout.isTTY = body === undefined;
  stdout.on('data', chunk => {
    out += chunk;
    const token = /Confirm ([a-f0-9]{64}): $/.exec(chunk.toString())?.[1];
    if (!token) return;
    prompted = true;
    Promise.resolve().then(() => onPrompt?.()).then(
      () => stdin.write(token + '\n'), error => stdin.destroy(error));
  });
  stderr.on('data', chunk => { err += chunk; });
  const status = await runTaskIntake(args, { command: 'intake-cli', anchorPath, stdin, stdout, stderr });
  return { status, prompted, out, err };
}

async function makePair(t) {
  const home = mkdtempSync(join(root, 'owner-intake-'));
  t.after(() => {
    assert.equal(dirname(realpathSync(home)),root);
    rmSync(home,{recursive:true,force:true});
  });
  const intake = join(home, 'intake');
  const ledgerDir = join(home, 'ledger');
  const outside = join(home, 'anchor');
  for (const path of [intake, ledgerDir, outside]) mkdirSync(path, { mode: 0o700 });
  const sqlite = join(intake, 'intake.sqlite');
  const ledger = join(ledgerDir, 'data.json');
  const anchor = join(outside, 'continuity.jsonl');
  const ledgerId = randomUUID();
  const intakeId = randomUUID();
  const at='2026-01-01T00:00:00.000Z';
  const ledgerData={schemaVersion:1,revision:1,seededAt:at,updatedAt:at,sourceNote:'Synthetic',sourceThread:null,tasks:[],history:[]};
  assert.ok(!ledgerData.intakeContinuityId);
  ledgerData.intakeContinuityId = ledgerId;
  await writeData(ledger, ledgerData);
  const ids = [];
  for (const command of ['one', 'two']) {
    const saved = await invoke(anchor, ['capture', intake, command], 'Self note\n');
    assert.equal(saved.status, 0, saved.err);
    const id = JSON.parse(saved.out).candidate.candidateId;
    const prepared = await invoke(anchor, ['prepare', intake, id, '0'], JSON.stringify(draft));
    assert.equal(prepared.status, 0, prepared.err);
    ids.push(id);
  }
  const db = new DatabaseSync(sqlite);
  try {
    db.exec('CREATE TABLE intake_continuity_identity (singleton INTEGER PRIMARY KEY CHECK (singleton = 1), pairId TEXT NOT NULL) STRICT');
    db.prepare('INSERT INTO intake_continuity_identity VALUES (1, ?)').run(intakeId);
  } finally {
    db.close();
  }
  writeFileSync(anchor, JSON.stringify({
    kind: 'pair', ledgerId, intakeId, restoreEpoch: randomUUID(),
    intakePath: sqlite, ledgerPath: ledger, ledgerRevision: ledgerData.revision,
  }) + '\n', { flag: 'wx', mode: 0o600 });
  return { intake, sqlite, ledger, anchor, ids };
}

for (const store of ['sqlite', 'ledger']) {
  test(`owner formalization refuses an independent ${store} rollback`, async t => {
    const { intake, sqlite, ledger, anchor, ids } = await makePair(t);
    const rolledBack = store === 'sqlite' ? sqlite : ledger;
    const original = readFileSync(rolledBack);
    const written = await invoke(anchor, ['formalize', intake, ids[0], '1']);
    assert.equal(written.status, 0, written.err);
    assert.ok(written.prompted);
    writeFileSync(rolledBack, original);
    const refused = await invoke(anchor, ['formalize', intake, ids[1], '1']);
    assert.equal(refused.status, 1);
    assert.match(refused.err, /intake-continuity-mismatch/);
    assert.equal(refused.prompted, false);
  });
}

test('owner confirmation expires when the displayed draft changes', async t => {
  const { intake, anchor, ids } = await makePair(t);
  const stale = await invoke(anchor, ['formalize', intake, ids[0], '1'], undefined, async () => {
    const saved = await invoke(anchor, ['prepare', intake, ids[0], '1'], JSON.stringify({ ...draft, title: 'Changed' }));
    assert.equal(saved.status, 0, saved.err);
  });
  assert.equal(stale.status, 1);
  assert.match(stale.err, /intake-confirmation-stale/);
  assert.equal(readFileSync(anchor, 'utf8').trim().split('\n').length, 1);
});

test('a reservation left by a failed canonical write blocks another attempt', async t => {
  const { intake, ledger, anchor, ids } = await makePair(t);
  writeFileSync(`${ledger}.lock`, 'held\n', { flag: 'wx' });
  assert.equal((await invoke(anchor, ['formalize', intake, ids[0], '1'])).status, 1);
  const refused = await invoke(anchor, ['formalize', intake, ids[0], '1']);
  assert.match(refused.err, /intake-anchor-unresolved/);
  assert.equal(refused.prompted, false);
});

test('an exact completed CLI retry returns the same receipt without a new confirmation', async t => {
  const {intake, anchor, ledger, ids}=await makePair(t);
  const first=await invoke(anchor,['formalize',intake,ids[0],'1']);
  assert.equal(first.status,0,first.err);
  const before=readFileSync(ledger,'utf8');
  const repeated=await invoke(anchor,['formalize',intake,ids[0],'1']);
  assert.equal(repeated.status,0,repeated.err);
  assert.equal(repeated.prompted,false);
  assert.deepEqual(JSON.parse(repeated.out),JSON.parse(first.out.trim().split('\n').at(-1)));
  assert.equal(readFileSync(ledger,'utf8'),before);
});

test('after a lost final journal write, exact CLI retry recovers the single committed receipt', async t => {
  const {intake, anchor, ledger, ids}=await makePair(t);
  const first=await invoke(anchor,['formalize',intake,ids[0],'1']);
  assert.equal(first.status,0,first.err);
  const lines=readFileSync(anchor,'utf8').trim().split('\n');
  assert.equal(lines.length,3);
  writeFileSync(anchor,lines.slice(0,2).join('\n')+'\n');
  const before=readFileSync(ledger,'utf8');
  const replay=await invoke(anchor,['formalize',intake,ids[0],'1']);
  assert.equal(replay.status,0,replay.err);
  assert.equal(replay.prompted,false);
  assert.deepEqual(JSON.parse(replay.out),JSON.parse(first.out.trim().split('\n').at(-1)));
  assert.equal(readFileSync(ledger,'utf8'),before);
  assert.equal(readFileSync(anchor,'utf8').trim().split('\n').length,3);
});

test('an interrupted journal-only attempt requires a fresh challenge and creates one task', async t => {
  const {intake, anchor, ledger, ids}=await makePair(t);
  const pair=JSON.parse(readFileSync(anchor,'utf8'));
  const interrupted={kind:'begin',candidateId:ids[0],ledgerRevision:pair.ledgerRevision,challengeDigest:'b'.repeat(64)};
  writeFileSync(anchor,JSON.stringify(interrupted)+'\n',{flag:'a'});
  const unrelated=JSON.parse(readFileSync(ledger,'utf8'));
  unrelated.revision++;
  unrelated.sourceNote='An unrelated change survived';
  await writeData(ledger,unrelated);
  const before=readFileSync(ledger,'utf8');
  const fresh=await invoke(anchor,['formalize',intake,ids[0],'1'],undefined,()=> {
    assert.equal(readFileSync(ledger,'utf8'),before);
  });
  assert.equal(fresh.status,0,fresh.err);
  assert.ok(fresh.prompted);
  const events=readFileSync(anchor,'utf8').trim().split('\n').map(JSON.parse);
  assert.deepEqual(events.map(event=>event.kind),['pair','begin','abort','begin','commit']);
  assert.notEqual(events[1].challengeDigest,events[3].challengeDigest);
  const after=JSON.parse(readFileSync(ledger,'utf8'));
  assert.equal(after.tasks.length,1);
  assert.equal(after.sourceNote,unrelated.sourceNote);
  assert.equal(after.revision,unrelated.revision+1);
  const replay=await invoke(anchor,['formalize',intake,ids[0],'1']);
  assert.equal(replay.status,0,replay.err);
  assert.equal(replay.prompted,false);
});
