import { Buffer } from 'node:buffer';
import process from 'node:process';
import { DatabaseSync } from 'node:sqlite';
import { TextDecoder } from 'node:util';
import { applyImport, planImport } from '../packages/hub-backup/index.mjs';
import {
  openReconciliationStore,
  RECONCILIATION_SCHEMA,
} from '../packages/hub-backup/sqlite-reconciliation.mjs';

const MAX_BYTES = 256 * 1024;

async function readBackup() {
  if (process.argv.length !== 2) throw new Error();

  const bytes = Buffer.alloc(MAX_BYTES);
  let length = 0;
  for await (const chunk of process.stdin) {
    if (chunk.length > MAX_BYTES - length) throw new Error();
    chunk.copy(bytes, length);
    length += chunk.length;
  }
  return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })
    .decode(bytes.subarray(0, length));
}

async function rehearse() {
  const text = await readBackup();
  const db = new DatabaseSync(':memory:');
  try {
    db.exec(RECONCILIATION_SCHEMA);
    const store = openReconciliationStore(db);
    await applyImport(await planImport(text, store));
    const { empty, generation } = store.readTarget();
    if (empty || generation !== 1) throw new Error();
  } finally {
    db.close();
  }
}

try {
  await rehearse();
  process.stdout.write('Backup rehearsal succeeded.\n');
} catch {
  process.stderr.write('Backup rehearsal failed.\n');
  process.exitCode = 1;
}
