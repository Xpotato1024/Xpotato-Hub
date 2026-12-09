import { closeSync, lstatSync, openSync } from 'node:fs';
import { isAbsolute } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createIntakeCore, listIntakeSelfNoteIds, readIntakeSelfNote } from './intake-core.mjs';

const applicationId = 0x48554243; // HUBC

function ensureDatabaseFile(path) {
  if (!lstatSync(path, { throwIfNoEntry: false })) {
    try {
      closeSync(openSync(path, 'wx', 0o600));
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
    }
  }
  if (!lstatSync(path).isFile()) throw new Error('regular intake database file required');
}

function identifyDatabase(db) {
  db.exec('BEGIN IMMEDIATE');
  try {
    const { application_id: id } = db.prepare('PRAGMA application_id').get();
    if (id !== applicationId) {
      const hasSchema = db.prepare('SELECT 1 FROM sqlite_schema LIMIT 1').get();
      if (id !== 0 || hasSchema) throw new Error('unexpected intake database');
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
export function openIntakeStore(path) {
  if (!isAbsolute(path)) throw new Error('absolute intake database path required');
  ensureDatabaseFile(path);
  const db = new DatabaseSync(path);
  try {
    db.exec('PRAGMA busy_timeout = 3000; PRAGMA synchronous = FULL');
    identifyDatabase(db);
    const { capture } = createIntakeCore(db);
    return { capture, close: () => db.close() };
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
  return readIntakeDatabase(path, db => readIntakeSelfNote(db, lookup));
}

export function listIntakeSelfNotes(path, identity, afterId) {
  const page = readIntakeDatabase(path, db => listIntakeSelfNoteIds(db, identity, afterId));
  if (page === null) throw new Error('intake database missing');
  return page;
}
