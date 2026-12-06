import { DatabaseSync } from 'node:sqlite';

export function openDatabase(path, schema) {
  const db = new DatabaseSync(path);
  try {
    db.exec('PRAGMA busy_timeout = 5000; PRAGMA synchronous = FULL;');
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
  ) STRICT;`);
  return {
    close: () => db.close(),
    pending: () => db.prepare('SELECT envelope FROM outbox ORDER BY rowid').all().map(({ envelope }) => JSON.parse(envelope)),
    save: (envelope) => db.prepare('INSERT INTO outbox VALUES (?, ?)').run(envelope.attemptId, JSON.stringify(envelope)),
    ack: (attemptId) => db.prepare('DELETE FROM outbox WHERE attempt_id = ?').run(attemptId),
  };
}
