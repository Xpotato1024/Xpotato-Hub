import { DatabaseSync } from 'node:sqlite';

export function openDatabase(path, schema, { readOnly = false, busyTimeout = 5000 } = {}) {
  const db = new DatabaseSync(path, { readOnly });
  try {
    db.exec(`PRAGMA busy_timeout = ${busyTimeout}; PRAGMA synchronous = FULL;`);
    db.exec(schema);
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

export function openOutbox(path) {
  const db = openDatabase(path, `CREATE TABLE IF NOT EXISTS outbox (
    attempt_id TEXT PRIMARY KEY, envelope TEXT NOT NULL
  ) STRICT;
  CREATE TABLE IF NOT EXISTS start_intents (
    attempt_id TEXT PRIMARY KEY
  ) STRICT;`);
  const reserve = db.prepare('INSERT OR IGNORE INTO start_intents VALUES (?)');
  const findIntent = db.prepare('SELECT 1 FROM start_intents WHERE attempt_id = ?');
  const deleteResult = db.prepare('DELETE FROM outbox WHERE attempt_id = ?');
  const deleteIntent = db.prepare('DELETE FROM start_intents WHERE attempt_id = ?');
  return {
    close: () => db.close(),
    pending: () => db.prepare('SELECT envelope FROM outbox ORDER BY rowid').all().map(({ envelope }) => JSON.parse(envelope)),
    save: (envelope) => db.prepare('INSERT INTO outbox VALUES (?, ?)').run(envelope.attemptId, JSON.stringify(envelope)),
    hasStart: (attemptId) => findIntent.get(attemptId) !== undefined,
    reserveStart: (attemptId) => reserve.run(attemptId).changes === 1,
    ack(attemptId) {
      db.exec('BEGIN IMMEDIATE');
      try {
        deleteResult.run(attemptId);
        deleteIntent.run(attemptId);
        db.exec('COMMIT');
      } catch (error) {
        db.exec('ROLLBACK');
        throw error;
      }
    },
  };
}
