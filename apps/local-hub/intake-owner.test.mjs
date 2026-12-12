import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { existsSync, statSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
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

// Wait for the prompt before injecting a terminal keystroke or killing its process.
const interruptAtPrompt = String.raw`
import errno, os, pty, re, signal, sys

action, expected, *command = sys.argv[1:]
pid, master = pty.fork()
if pid == 0:
    os.execv(command[0], command)

def deadline(*_):
    raise TimeoutError("intake CLI did not exit after the prompt")

output = bytearray()
interrupted = False
signal.signal(signal.SIGALRM, deadline)
signal.alarm(15)
try:
    while True:
        try:
            chunk = os.read(master, 4096)
        except OSError as error:
            if error.errno != errno.EIO:
                raise
            break
        if not chunk:
            break
        output.extend(chunk)
        if not interrupted and re.search(rb"Confirm [0-9a-f]{64}: $", output):
            lock = os.environ["XPOTATO_HUB_INTAKE_ANCHOR"] + ".lock"
            assert os.path.isfile(lock)
            if action == "replace":
                os.unlink(lock)
                with open(lock, "xb") as replacement:
                    replacement.write(b"replacement")
            if action == "kill":
                os.kill(pid, signal.SIGKILL)
            else:
                os.write(master, b"\x03")
            interrupted = True
    _, status = os.waitpid(pid, 0)
    pid = 0
    assert interrupted, "confirmation prompt was never displayed"
    assert os.waitstatus_to_exitcode(status) == int(expected), status
finally:
    signal.alarm(0)
    if pid:
        os.kill(pid, signal.SIGKILL)
        os.waitpid(pid, 0)
    os.close(master)
    sys.stdout.buffer.write(output)
`;

for (const [action, name, exitCode] of [
  ['cancel', 'Linux PTY Ctrl-C releases the anchor lock and supports a fresh confirmation', 1],
  ['replace', 'Linux PTY Ctrl-C preserves a replacement anchor lock', 1],
  ['kill', 'Linux PTY SIGKILL leaves the anchor locked with an explicit recovery action', -9],
]) {
  test(name, { skip: process.platform !== 'linux' }, async t => {
    const { intake, sqlite, ledger, anchor, ids } = await makePair(t);
    const args = ['formalize', intake, ids[0], '1'];
    const paths = [anchor, sqlite, ledger];
    const before = paths.map(path => readFileSync(path));
    const lock = `${anchor}.lock`;
    const cli = fileURLToPath(new URL('../../scripts/task-intake.mjs', import.meta.url));
    const result = spawnSync('python3', ['-I', '-c', interruptAtPrompt, action, String(exitCode),
      process.execPath, cli, ...args], {
      encoding: 'utf8',
      env: { ...process.env, XPOTATO_HUB_INTAKE_ANCHOR: anchor },
    });
    assert.ifError(result.error);
    assert.equal(result.status, 0, result.stdout + result.stderr);
    assert.deepEqual(paths.map(path => readFileSync(path)), before);

    if (action !== 'kill') assert.match(result.stdout, /intake-owner-confirmation-cancelled/);
    if (action === 'cancel') {
      assert.equal(existsSync(lock), false);
      const retry = await invoke(anchor, args);
      assert.equal(retry.status, 0, retry.err);
      assert.equal(retry.prompted, true);
      assert.equal(JSON.parse(readFileSync(ledger, 'utf8')).tasks.length, 1);
      return;
    }

    const held = statSync(lock, { bigint: true });
    if (action === 'replace') assert.equal(readFileSync(lock, 'utf8'), 'replacement');
    const retry = await invoke(anchor, args);
    assert.equal(retry.status, 1);
    assert.equal(retry.prompted, false);
    assert.match(retry.err, /^intake-anchor-locked: .*remove .*\.lock file and retry\./);
    assert.equal(statSync(lock, { bigint: true }).ino, held.ino);
    assert.deepEqual(paths.map(path => readFileSync(path)), before);
  });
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

const readJournal = path => readFileSync(path, 'utf8').trim().split('\n').map(JSON.parse);

async function interruptedReservation(fixture, index=0) {
  const {intake, ledger, anchor, ids}=fixture;
  const lock = ledger + '.lock';
  writeFileSync(lock, 'held\n', { flag:'wx' });
  const first = await invoke(anchor, ['formalize', intake, ids[index], '1']);
  assert.equal(first.status, 1);
  assert.ok(first.prompted);
  const journal = readJournal(anchor);
  assert.equal(journal.at(-1).kind, 'begin');
  assert.equal(journal.at(-1).candidateId, ids[index]);
  return { lock, pending:journal.at(-1) };
}

test('a blocked canonical writer does not abort a reservation; once unlocked recovery requires a fresh challenge', async t => {
  const f=await makePair(t);
  const {intake, ledger, anchor, ids}=f;
  const {lock,pending}=await interruptedReservation(f);
  const before = readFileSync(ledger, 'utf8');
  const refused = await invoke(anchor, ['formalize', intake, ids[0], '1']);
  assert.equal(refused.status, 1);
  assert.match(refused.err, /ロック/);
  assert.equal(refused.prompted, false);
  assert.deepEqual(readJournal(anchor).at(-1), pending);
  assert.equal(readFileSync(ledger, 'utf8'), before);
  unlinkSync(lock); // The fixture owns this lock; production recovery never removes it.
  const fresh=await invoke(anchor, ['formalize', intake, ids[0], '1'], undefined, () => {
    assert.equal(readFileSync(ledger, 'utf8'), before);
    assert.deepEqual(readJournal(anchor).map(row => row.kind), ['pair','begin','abort']);
  });
  assert.equal(fresh.status, 0, fresh.err);
  assert.ok(fresh.prompted);
  const journal = readJournal(anchor);
  assert.deepEqual(journal.map(row => row.kind), ['pair','begin','abort','begin','commit']);
  assert.notEqual(journal[3].challengeDigest, pending.challengeDigest);
  assert.notEqual(journal[3].taskId, pending.taskId);
  const data=JSON.parse(readFileSync(ledger,'utf8'));
  assert.deepEqual(data.tasks.map(task => task.id), [journal[3].taskId]);
  assert.equal(data.workflow.commands.filter(row => row.formalization).length, 1);
});

test('uncertain or mismatched reservation evidence is never discarded', async t => {
  for (const mode of ['altered-id','canonical-task','unrecognized-reference','different-draft','legacy-begin']) await t.test(mode, async st => {
    const f=await makePair(st);
    const {intake, sqlite, ledger, anchor, ids}=f;
    const {lock,pending}=await interruptedReservation(f);
    unlinkSync(lock);
    if (mode === 'altered-id') {
      const db=new DatabaseSync(sqlite);
      try { db.prepare('UPDATE intake_self_note_reservation SET taskId = ?').run('intake-task-'+'f'.repeat(32)); }
      finally { db.close(); }
    }
    if (mode === 'legacy-begin') {
      const [pair, {taskId:unusedTask, commandId:unusedCommand, ...legacy}]=readJournal(anchor);
      assert.ok(unusedTask && unusedCommand);
      writeFileSync(anchor, [pair, legacy].map(record => JSON.stringify(record)).join('\n')+'\n');
    }
    if (mode === 'canonical-task') {
      const data=JSON.parse(readFileSync(ledger,'utf8'));
      data.revision++;
      data.tasks.push({id:pending.taskId,...draft,status:'未確認',deadline:null,updatedAt:data.updatedAt,
        verifiedAt:null,sourceUrl:null,progressThread:null,progressRef:null,notes:'',completionNote:''});
      await writeData(ledger,data);
    }
    if (mode === 'unrecognized-reference') {
      const data=JSON.parse(readFileSync(ledger,'utf8'));
      data.revision++;
      data.futureArchive={references:[pending.commandId]};
      await writeData(ledger,data);
    }
    const old=readFileSync(anchor,'utf8');
    const result=await invoke(anchor,['formalize',intake,ids[mode==='different-draft'?1:0],'1']);
    assert.equal(result.status,1);
    assert.match(result.err,/intake-anchor-unresolved/);
    assert.equal(result.prompted,false);
    assert.equal(readFileSync(anchor,'utf8'),old);
    const db=new DatabaseSync(sqlite,{readOnly:true});
    try { assert.equal(db.prepare('SELECT COUNT(*) AS count FROM intake_self_note_reservation').get().count,1); }
    finally { db.close(); }
  });
});

test('interruption after discard but before journal abort remains recoverable', async t => {
  const f=await makePair(t);
  const {intake,sqlite,ledger,anchor,ids}=f;
  const {lock,pending}=await interruptedReservation(f);
  unlinkSync(lock);
  const db=new DatabaseSync(sqlite);
  try { assert.equal(db.prepare('DELETE FROM intake_self_note_reservation').run().changes,1); }
  finally { db.close(); }
  const fresh=await invoke(anchor,['formalize',intake,ids[0],'1']);
  assert.equal(fresh.status,0,fresh.err);
  assert.ok(fresh.prompted);
  const journal=readJournal(anchor);
  assert.deepEqual(journal.map(row=>row.kind),['pair','begin','abort','begin','commit']);
  assert.notEqual(journal[3].taskId,pending.taskId);
  assert.equal(JSON.parse(readFileSync(ledger,'utf8')).tasks.length,1);
});

test('recovery keeps an earlier committed receipt and removes only the exact pending reservation', async t => {
  const f=await makePair(t);
  const {intake,sqlite,ledger,anchor,ids}=f;
  const committed=await invoke(anchor,['formalize',intake,ids[0],'1']);
  assert.equal(committed.status,0,committed.err);
  const before=JSON.parse(readFileSync(ledger,'utf8'));
  const {lock,pending}=await interruptedReservation(f,1);
  unlinkSync(lock);
  const noTerminal=await invoke(anchor,['formalize',intake,ids[1],'1'],'');
  assert.equal(noTerminal.status,1);
  assert.match(noTerminal.err,/intake-owner-terminal-required/);
  assert.deepEqual(readJournal(anchor).at(-1),pending);
  const fresh=await invoke(anchor,['formalize',intake,ids[1],'1'],undefined,()=>{
    const db=new DatabaseSync(sqlite,{readOnly:true});
    try {
      assert.deepEqual(db.prepare('SELECT candidateId FROM intake_self_note_reservation').all().map(row=>row.candidateId),[ids[0]]);
    } finally { db.close(); }
  });
  assert.equal(fresh.status,0,fresh.err);
  const after=JSON.parse(readFileSync(ledger,'utf8'));
  assert.equal(after.tasks.length,2);
  assert.deepEqual(after.tasks[0],before.tasks[0]);
  assert.deepEqual(after.workflow.commands[0],before.workflow.commands[0]);
  assert.equal(after.revision,before.revision+1);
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
