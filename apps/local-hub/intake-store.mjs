import { closeSync, lstatSync, openSync } from 'node:fs';
import { isAbsolute } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  createIntakeCore, createPrivateIntakeReservations,
  listIntakeSelfNoteIds, readIntakeSelfNoteWithDraft, reservationDraft,
} from './intake-core.mjs';

const applicationId = 0x48554243; // HUBC

function ensureDatabaseFile(path, create) {
  if (!lstatSync(path, { throwIfNoEntry: false })) {
    if (!create) return false;
    try {
      closeSync(openSync(path, 'wx', 0o600));
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
    }
  }
  if (!lstatSync(path).isFile()) throw new Error('regular intake database file required');
  return true;
}

function identifyDatabase(db, create) {
  db.exec('BEGIN IMMEDIATE');
  try {
    const { application_id: id } = db.prepare('PRAGMA application_id').get();
    if (id !== applicationId) {
      if (!create || id !== 0 || db.prepare('SELECT 1 FROM sqlite_schema LIMIT 1').get()) throw new Error('unexpected intake database');
      db.exec(`PRAGMA application_id = ${applicationId}`);
    }
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

// The caller supplies the dedicated database path inside a trusted private local
// directory and passes the authorized actor and scope required by intake-core.
// The caller closes this store when it is no longer needed.
export function openIntakeStore(path, { create = true } = {}) {
  return openIntakeDatabase(path, create, createIntakeCore);
}

// The trusted local caller configures verification for this intake and ledger pair.
export function openPrivateIntakeReservationStore(path, dependencies, { create = true } = {}) {
  return openIntakeDatabase(path, create, db => {
    createIntakeCore(db);
    return createPrivateIntakeReservations(db, dependencies);
  });
}

// Share the private intake database identity without giving the normal owner
// CLI a dependency on orchestrator intake. Host-only callers own initializer.
export function openPrivateIntakeExtension(path, initialize, { create = false } = {}) {
  return openIntakeDatabase(path, create, initialize);
}

function openIntakeDatabase(path, create, initialize) {
  if (!isAbsolute(path)) throw new Error('absolute intake database path required');
  if (!ensureDatabaseFile(path, create)) return null;
  const db = new DatabaseSync(path);
  try {
    db.exec('PRAGMA busy_timeout = 3000; PRAGMA synchronous = FULL');
    identifyDatabase(db, create);
    return { ...initialize(db), close: () => db.close() };
  } catch (error) {
    db.close();
    throw error;
  }
}

function readIntakeDatabase(path, read) {
  if (!isAbsolute(path)) throw new Error('absolute intake database path required');
  const file = lstatSync(path, { throwIfNoEntry: false });
  if (!file) return null;
  if (!file.isFile()) throw new Error('regular intake database file required');
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    db.exec('PRAGMA busy_timeout = 3000');
    if (db.prepare('PRAGMA application_id').get().application_id !== applicationId) {
      throw new Error('unexpected intake database');
    }
    return read(db);
  } finally {
    db.close();
  }
}

export function lookupIntakeSelfNote(path, lookup) {
  return readIntakeDatabase(path, db => readIntakeSelfNoteWithDraft(db, lookup));
}

export function listIntakeSelfNotes(path, identity, afterId) {
  const page = readIntakeDatabase(path, db => listIntakeSelfNoteIds(db, identity, afterId));
  if (page === null) throw new Error('intake database missing');
  return page;
}

export function readPrivateIntakeDraft(path, lookup) {
  return readIntakeDatabase(path, db => reservationDraft(db, lookup));
}

function readIntakeContinuity(db) {
  const tables = db.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = ?");
  const identity = tables.get('intake_continuity_identity')
    ? db.prepare('SELECT pairId FROM intake_continuity_identity WHERE singleton = 1').get()
    : null;
  const reservations = tables.get('intake_self_note_reservation')
    ? db.prepare('SELECT * FROM intake_self_note_reservation').all()
    : [];
  return { pairId: identity?.pairId, reservations };
}

export function readPrivateIntakeContinuity(path) {
  return readIntakeDatabase(path, readIntakeContinuity);
}

// Owner-local recovery only. The caller holds both the anchor and canonical
// writer locks and verifies the rest of this SQLite snapshot against them.
export function discardPrivateIntakeReservation(path, expected, verifyRemaining) {
  const store = openIntakeDatabase(path, false, db => ({
    discard() {
      db.exec('BEGIN IMMEDIATE');
      try {
        const snapshot = readIntakeContinuity(db);
        const rows = snapshot.reservations.filter(row => row.candidateId === expected.candidateId);
        if (rows.length !== 1 || Object.keys(rows[0]).length !== Object.keys(expected).length ||
            Object.entries(expected).some(([key, value]) => !Object.hasOwn(rows[0], key) || rows[0][key] !== value)) {
          throw Object.assign(new Error('intake-anchor-unresolved'), { status: 409 });
        }
        verifyRemaining({ ...snapshot, reservations: snapshot.reservations.filter(row => row !== rows[0]) });
        const result = db.prepare('DELETE FROM intake_self_note_reservation WHERE candidateId = ? AND actorId = ? AND scopeId = ?')
          .run(expected.candidateId, expected.actorId, expected.scopeId);
        if (result.changes !== 1) throw new Error('intake-reservation-delete-incomplete');
        db.exec('COMMIT');
      } catch (error) {
        db.exec('ROLLBACK');
        throw error;
      }
    },
  }));
  if (!store) throw Object.assign(new Error('intake-continuity-mismatch'), { status: 409 });
  try { store.discard(); } finally { store.close(); }
}
