import { closeSync, constants, fstatSync, fsyncSync, lstatSync, openSync, readFileSync, realpathSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, parse, relative, resolve, sep } from 'node:path';
import { createHash, randomBytes } from 'node:crypto';
import { createInterface } from 'node:readline/promises';
import { performance } from 'node:perf_hooks';
import { discardPrivateIntakeReservation, openPrivateIntakeReservationStore, readPrivateIntakeContinuity, readPrivateIntakeDraft } from './intake-store.mjs';
import { intakeReservationIds } from './intake-core.mjs';
import { createIntakeFormalizePlanner } from './domain/intake-formalize-plan.mjs';
import { digest, ensureWorkflow } from './domain/workflow.mjs';
import { loadData, transaction, writeFormalIntakeTask } from './storage/store.mjs';

const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const conflict = code => Object.assign(new Error(code), { status: 409 });
const same = (left, right) => digest(left) === digest(right);
const fields = ['project', 'title', 'owner', 'nextAction'];

function checkPath(path, directory = false) {
  if (typeof path !== 'string' || !isAbsolute(path) || resolve(path) !== path || path === parse(path).root ||
      (process.platform === 'win32' && !/^[A-Za-z]:[\\/][^:]*$/.test(path))) {
    throw conflict('intake-continuity-path-invalid');
  }
  const entry = lstatSync(path);
  if (realpathSync.native(path) !== path || (directory ? !entry.isDirectory() : !entry.isFile() || entry.nlink !== 1) ||
      (process.getuid && (entry.uid !== process.getuid() || (directory && (entry.mode & 0o077) !== 0)))) {
    throw conflict('intake-continuity-path-invalid');
  }
  return path;
}

function contains(root, path) {
  const child = relative(root, path);
  return child === '' || (!isAbsolute(child) && child !== '..' && !child.startsWith(`..${sep}`));
}

async function withAnchor(path, operation) {
  checkPath(path);
  checkPath(dirname(path), true);
  const lockPath = `${path}.lock`;
  let lock;
  try {
    lock = openSync(lockPath, 'wx', 0o600);
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
    throw conflict('intake-anchor-locked: Stop formalization and restore operations. Verify the lock is stale, reconcile the journal and both stores, then remove the configured anchor\'s .lock file and retry.');
  }
  try {
    return await operation(checkPath(path));
  } finally {
    try {
      const owned = fstatSync(lock, { bigint: true });
      const current = lstatSync(lockPath, { bigint: true, throwIfNoEntry: false });
      if (current?.isFile() && current.dev === owned.dev && current.ino === owned.ino) {
        unlinkSync(lockPath);
      }
    } finally {
      closeSync(lock);
    }
  }
}

function append(path, entry) {
  const fd = openSync(path, constants.O_WRONLY | constants.O_APPEND);
  try {
    writeFileSync(fd, JSON.stringify(entry) + '\n');
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

// The owner-controlled restore entry point must call this before replacing either store.
export function invalidateIntakeContinuityForRestore(anchorPath, restore) {
  return withAnchor(anchorPath, path => {
    append(path, { kind: 'invalidated' });
    return restore();
  });
}

function readAnchor(path, intakePath) {
  const text = readFileSync(path, 'utf8');
  if (!text.endsWith('\n')) throw conflict('intake-anchor-unresolved');
  const [pair, ...events] = text.trimEnd().split('\n').map(line => JSON.parse(line));
  if (pair?.kind !== 'pair' || pair.intakePath !== intakePath ||
      ![pair.intakeId, pair.ledgerId, pair.restoreEpoch].every(id => typeof id === 'string' && uuid.test(id)) ||
      new Set([pair.intakeId, pair.ledgerId, pair.restoreEpoch]).size !== 3 ||
      !Number.isSafeInteger(pair.ledgerRevision) || pair.ledgerRevision < 0) {
    throw conflict('intake-anchor-target-invalid');
  }
  const ledgerPath = checkPath(pair.ledgerPath);
  const roots = [dirname(path), dirname(intakePath), dirname(ledgerPath)];
  checkPath(roots[1], true);
  checkPath(roots[2], true);
  if (roots.some((root, index) =>
    roots.some((other, otherIndex) => index !== otherIndex && contains(root, other)))) {
    throw conflict('intake-restore-domains-overlap');
  }
  const entries = [];
  let pending = null;
  for (let index = 0; index < events.length; index += 2) {
    const [begin, commit] = events.slice(index, index + 2);
    if (begin?.kind === 'begin' && commit === undefined && index === events.length - 1) {
      pending = begin;
      break;
    }
    if (begin?.kind === 'begin' && commit?.kind === 'abort' &&
        begin.candidateId === commit.candidateId && begin.challengeDigest === commit.challengeDigest) {
      continue;
    }
    if (begin?.kind !== 'begin' || commit?.kind !== 'commit' ||
        begin.candidateId !== commit.reservation?.candidateId || !commit.receipt) {
      throw conflict('intake-anchor-unresolved');
    }
    entries.push(commit);
  }
  return { pair, entries, ledgerPath, pending };
}

function verifySnapshot(pair, entries, sqlite, data) {
  const receipts = ensureWorkflow(data).commands.filter(receipt => receipt.formalization === true);
  const byCandidate = new Map(sqlite.reservations.map(row => [row.candidateId, row]));
  const floor = entries.at(-1)?.receipt.revision ?? pair.ledgerRevision;
  if (sqlite.pairId !== pair.intakeId || data.intakeContinuityId !== pair.ledgerId || data.revision < floor ||
      sqlite.reservations.length !== entries.length || receipts.length !== entries.length ||
      entries.some(({ reservation, receipt }, index) =>
        !byCandidate.has(reservation.candidateId) || !same(byCandidate.get(reservation.candidateId), reservation) ||
        !same(receipts[index], receipt) || !data.tasks.some(task => task.id === receipt.taskId))) {
    throw conflict('intake-continuity-mismatch');
  }
}

async function confirm(stdin, stdout, preview, target, challenge) {
  if (!stdin.isTTY || !stdout.isTTY) throw conflict('intake-owner-terminal-required');
  const text = Object.fromEntries(fields.map(field => [field, preview[field]]));
  const display = JSON.stringify({ target, ...text }, null, 2)
    .replace(/[\p{Cf}\u007f-\u009f\u2028\u2029]/gu, char => `\\u{${char.codePointAt(0).toString(16)}}`);
  // Non-raw input lets the terminal deliver Ctrl-C as a process SIGINT.
  const terminal = createInterface({ input: stdin, output: stdout, terminal: false });
  const interrupted = new globalThis.AbortController();
  const cancel = () => interrupted.abort();
  process.on('SIGINT', cancel);
  try {
    stdout.write(display + '\n');
    const deadline = performance.now() + 120_000;
    const signal = globalThis.AbortSignal.any([interrupted.signal, globalThis.AbortSignal.timeout(120_000)]);
    const answer = await terminal.question(`Confirm ${challenge}: `, { signal });
    if (answer !== challenge || performance.now() >= deadline) throw conflict('intake-owner-confirmation-required');
    return () => performance.now() < deadline;
  } catch (error) {
    if (interrupted.signal.aborted) throw conflict('intake-owner-confirmation-cancelled');
    throw error;
  } finally {
    process.off('SIGINT', cancel);
    terminal.close();
  }
}

export async function formalizeOwnerIntake(intakePath, lookup, { anchorPath, stdin, stdout }) {
  if (!anchorPath) throw conflict('intake-continuity-not-configured');
  return withAnchor(anchorPath, async path => {
    const { pair, entries, ledgerPath, pending } = readAnchor(path, intakePath);
    const readSQLite = () => {
      const snapshot = readPrivateIntakeContinuity(checkPath(intakePath));
      if (!snapshot) throw conflict('intake-continuity-mismatch');
      return snapshot;
    };
    const readLedger = () => loadData(checkPath(ledgerPath));
    const displayed = readPrivateIntakeDraft(checkPath(intakePath), lookup);
    const { actorId, scopeId, candidateId, expectedVersion } = lookup;
    const verifyDraft = current => {
      if (!current || current.projection.missingFields.length || current.projection.version !== expectedVersion ||
          current.projectionDigest !== displayed?.projectionDigest) {
        throw conflict('intake-confirmation-stale');
      }
    };
    verifyDraft(displayed);
    const hasIds = begin => Object.hasOwn(begin, 'taskId') || Object.hasOwn(begin, 'commandId');
    const validIds = begin => typeof begin.taskId === 'string' && typeof begin.commandId === 'string' &&
      /^intake-task-[a-f0-9]{32}$/.test(begin.taskId) && /^intake-create-[a-f0-9]{32}$/.test(begin.commandId);
    const mayBeCommitted = (data, {taskId, commandId}) => {
      // These IDs are opaque and ASCII. Treat any occurrence in the canonical
      // ledger as evidence, even in a collection added by a future schema.
      const serialized = JSON.stringify(data);
      return serialized.includes(taskId) || serialized.includes(commandId);
    };
    if (pending) {
      // Take the existing canonical writer lock while holding the anchor;
      // the replay result leaves canonical data/revision unchanged.
      const recovered = await transaction(checkPath(ledgerPath), data => {
        if (!Number.isSafeInteger(pending.ledgerRevision) || pending.ledgerRevision < 1 ||
            data.revision < pending.ledgerRevision || (hasIds(pending) && !validIds(pending)) ||
            typeof pending.challengeDigest !== 'string' || !/^[a-f0-9]{64}$/.test(pending.challengeDigest) ||
            typeof pending.candidateId !== 'string' || !/^[a-f0-9]{64}$/.test(pending.candidateId)) {
          throw conflict('intake-anchor-unresolved');
        }
        const sqlite = readSQLite();
        const bound = sqlite.reservations.find(row => row.candidateId === pending.candidateId);
        const abort = () => append(path, { kind: 'abort', candidateId: pending.candidateId,
          challengeDigest: pending.challengeDigest });
        if (!bound) {
          verifySnapshot(pair, entries, sqlite, data);
          if (hasIds(pending) && mayBeCommitted(data, pending)) throw conflict('intake-anchor-unresolved');
          abort();
          return {replay:true};
        }
        if (pending.candidateId !== candidateId || pending.actorId !== actorId || pending.scopeId !== scopeId ||
            pending.frozenRevision !== expectedVersion || pending.projectionDigest !== displayed.projectionDigest ||
            bound.actorId !== actorId || bound.scopeId !== scopeId ||
            bound.ledgerId !== pair.ledgerId || bound.restoreEpoch !== pair.restoreEpoch ||
            bound.frozenRevision !== expectedVersion || bound.projectionDigest !== displayed.projectionDigest ||
            bound.challengeDigest !== pending.challengeDigest || !validIds(bound) ||
            (hasIds(pending) && (bound.taskId !== pending.taskId || bound.commandId !== pending.commandId))) {
          throw conflict('intake-anchor-unresolved');
        }
        const receipt = ensureWorkflow(data).commands.find(row => row.formalization === true &&
          row.taskId === bound.taskId && row.commandId === bound.commandId);
        if (receipt) {
          if (receipt.revision !== pending.ledgerRevision + 1 ||
              receipt.hash !== digest({ledgerId:bound.ledgerId,restoreEpoch:bound.restoreEpoch,
                frozenRevision:bound.frozenRevision,projectionDigest:bound.projectionDigest,
                taskId:bound.taskId,commandId:bound.commandId})) throw conflict('intake-anchor-unresolved');
          const recovery = {kind:'commit',reservation:bound,receipt};
          verifySnapshot(pair,[...entries,recovery],sqlite,data);
          // Recover the journal, not a second canonical write.
          append(path,recovery);
          return {replay:true,receipt};
        }
        // Legacy begins omit IDs and cannot provide an exact abort binding.
        if (!hasIds(pending) || mayBeCommitted(data, pending)) throw conflict('intake-anchor-unresolved');
        if (!stdin.isTTY || !stdout.isTTY) throw conflict('intake-owner-terminal-required');
        const expected = { candidateId, actorId, scopeId, ledgerId:pair.ledgerId, restoreEpoch:pair.restoreEpoch,
          frozenRevision:expectedVersion, projectionDigest:pending.projectionDigest, challengeDigest:pending.challengeDigest,
          taskId:pending.taskId, commandId:pending.commandId };
        discardPrivateIntakeReservation(checkPath(intakePath), expected, remaining => verifySnapshot(pair, entries, remaining, data));
        // SQLite commits first. If interrupted here, the next retry sees the
        // journal-only case above and still needs a fresh owner confirmation.
        abort();
        return {replay:true};
      });
      if (recovered.receipt) {
        stdout.write(JSON.stringify(recovered.receipt) + '\n');
        return 0;
      }
    }
    const before = await readLedger();
    verifySnapshot(pair, entries, readSQLite(), before);
    const prior = entries.find(entry => entry.reservation.candidateId === candidateId);
    if (prior) {
      const stored = prior.reservation;
      if (stored.actorId !== actorId || stored.scopeId !== scopeId ||
          stored.frozenRevision !== expectedVersion || stored.projectionDigest !== displayed.projectionDigest) {
        throw conflict('intake-draft-reserved');
      }
      // Readback of a completed exact registration never extends or repeats approval.
      stdout.write(JSON.stringify(prior.receipt) + '\n');
      return 0;
    }
    const challenge = randomBytes(32).toString('hex');
    const fresh = await confirm(stdin, stdout, displayed.projection.preview, pair.ledgerId, challenge);
    const assertCurrent = data => {
      if (!fresh() || data.revision !== before.revision) throw conflict('intake-confirmation-stale');
      verifySnapshot(pair, entries, readSQLite(), data);
      verifyDraft(readPrivateIntakeDraft(intakePath, lookup));
    };
    assertCurrent(await readLedger());

    const target = { ledgerId: pair.ledgerId, restoreEpoch: pair.restoreEpoch };
    const fence = { ...target, state: 'healthy' };
    const continuityProof = Symbol();
    const ownerProof = Symbol();
    const ownerBinding = {
      role: 'intake-owner', actorId, scopeId, candidateId, frozenRevision: expectedVersion,
      projectionDigest: displayed.projectionDigest, ...target, challenge,
    };
    const store = openPrivateIntakeReservationStore(intakePath, {
      acquireContinuity(proof, requested) {
        return fresh() && proof === continuityProof && same(requested, target) ? { ...fence, release() {} } : null;
      },
      verifyLocalOwner: (proof, binding) => fresh() && proof === ownerProof && same(binding, ownerBinding),
    }, { create: false });
    if (!store) throw conflict('intake-continuity-mismatch');
    try {
      const challengeDigest = createHash('sha256')
        .update(JSON.stringify(['intake-reservation-challenge-v1',challenge])).digest('hex');
      const ids = intakeReservationIds(ownerBinding);
      append(path,{...ids,kind:'begin',candidateId,actorId,scopeId,frozenRevision:expectedVersion,
        projectionDigest:displayed.projectionDigest,ledgerRevision:before.revision,challengeDigest});
      const reservation = store.reserve({
        ...lookup, ...target, projectionDigest: displayed.projectionDigest,
        challenge, ownerProof, continuityProof,
      });
      if (reservation?.state !== 'pending' || reservation.binding.taskId !== ids.taskId ||
          reservation.binding.commandId !== ids.commandId) throw conflict('intake-reservation-missing');
      const expectedRow = {
        actorId, scopeId, candidateId, ...reservation.binding,
        challengeDigest,
      };
      const { taskId, commandId } = reservation.binding;
      const verifyPending = data => {
        if (!fresh() || data.revision !== before.revision) throw conflict('intake-confirmation-stale');
        const sqlite = readSQLite();
        const rows = sqlite.reservations.filter(row => row.candidateId === candidateId);
        if (rows.length !== 1 || !same(rows[0], expectedRow) || data.tasks.some(task => task.id === taskId) ||
            ensureWorkflow(data).commands.some(receipt => receipt.commandId === commandId)) {
          throw conflict('intake-continuity-mismatch');
        }
        verifySnapshot(pair, entries, { ...sqlite, reservations: sqlite.reservations.filter(row => row.candidateId !== candidateId) }, data);
        verifyDraft(readPrivateIntakeDraft(intakePath, lookup));
      };
      verifyPending(await readLedger());
      const confirmationProof = Symbol();
      const expectedConfirmation = { ...reservation.binding, expectedLedgerRevision: before.revision };
      const planner = createIntakeFormalizePlanner({
        verifyLocalConfirmation: (proof, binding) =>
          fresh() && proof === confirmationProof && same(binding, expectedConfirmation),
      });
      const plan = planner({
        frozen: { revision: expectedVersion, projectionDigest: displayed.projectionDigest, taskId, commandId },
        target: { ...target, state: 'resolved' },
        ledger: { ...target, revision: before.revision, task: null, receipt: null },
        reservation, fence, expectedLedgerRevision: before.revision, proof: confirmationProof,
      });
      if (plan.kind !== 'eligible') throw conflict('intake-formalization-refused');
      const result = await writeFormalIntakeTask(ledgerPath, {
        plan, projection: displayed.projection.preview,
        recheck(checkedPlan, revision, data) {
          if (checkedPlan !== plan || revision !== before.revision) return false;
          verifyPending(data);
          return true;
        },
      });
      if (result.replay || !result.receipt) throw conflict('intake-canonical-receipt-missing');
      const entry = { kind: 'commit', reservation: expectedRow, receipt: result.receipt };
      verifySnapshot(pair, [...entries, entry], readSQLite(), result.data);
      append(path, entry);
      stdout.write('\n' + JSON.stringify(result.receipt) + '\n');
      return 0;
    } finally {
      store.close();
    }
  });
}
