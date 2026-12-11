import { Buffer } from 'node:buffer';
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, realpathSync } from 'node:fs';
import { resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import { listCiRepairCandidates } from './ci-repair-candidates-db.mjs';

const maxExportBytes = 256n * 1024n * 1024n;
const signature = Buffer.from('SQLite format 3\0');
const localPath = path => process.platform === 'win32'
  ? /^[a-z]:[\\/]/i.test(path) && !path.slice(2).includes(':')
  : !path.startsWith('//');

function assertNoSidecars(path) {
  for (const suffix of ['-wal', '-shm', '-journal']) {
    if (lstatSync(path + suffix, { throwIfNoEntry: false })) throw new Error('Unexpected SQLite sidecar');
  }
}

function assertSameFile(before, after) {
  if (!after.isFile() || before.dev !== after.dev || before.ino !== after.ino ||
      before.size !== after.size || before.mtimeNs !== after.mtimeNs || before.ctimeNs !== after.ctimeNs) {
    throw new Error('SQLite export changed during inspection');
  }
}

function readStandaloneExport(input, limit) {
  const source = resolve(input);
  if (!localPath(source)) throw new Error('Expected a local SQLite export');
  const before = lstatSync(source, { bigint: true });
  if (!before.isFile() || before.size < 100n || before.size > maxExportBytes) {
    throw new Error('Expected a bounded regular SQLite file');
  }
  const path = realpathSync(source);
  if (!localPath(path)) throw new Error('Expected a local SQLite export');
  assertNoSidecars(path);
  const fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  try {
    assertSameFile(before, fstatSync(fd, { bigint: true }));
    const header = Buffer.alloc(20);
    if (readSync(fd, header, 0, header.length, 0) !== header.length ||
        !header.subarray(0, 16).equals(signature) || header[18] !== 1 || header[19] !== 1) {
      throw new Error('Expected a standalone rollback-mode SQLite export');
    }

    // The export must stay quiescent. Immutable mode skips locking and sidecar creation.
    const uri = pathToFileURL(path).href + '?mode=ro&immutable=1';
    const db = new DatabaseSync(uri, { readOnly: true, allowExtension: false });
    let rows;
    try {
      db.exec('PRAGMA trusted_schema = OFF; PRAGMA query_only = ON; PRAGMA temp_store = MEMORY;');
      rows = listCiRepairCandidates(db, limit);
    } finally {
      db.close();
    }
    assertNoSidecars(path);
    assertSameFile(before, fstatSync(fd, { bigint: true }));
    assertSameFile(before, lstatSync(source, { bigint: true }));
    return rows;
  } finally {
    closeSync(fd);
  }
}

export function runCiRepairCandidates(args, {
  command = 'node apps/local-hub/list-ci-repair-candidates.mjs',
} = {}) {
  const [path, limit] = args;
  if (args.length > 2 || !path || /^(?:-|file:|:memory:$)/i.test(path) ||
      (limit !== undefined && (!/^(?:[1-9][0-9]?|100)$/.test(limit) || /\s/.test(limit)))) {
    console.error(`Usage: ${command} <database-path> [limit (1-100)]`);
    return 2;
  }

  try {
    console.log(JSON.stringify(readStandaloneExport(path, limit === undefined ? undefined : Number(limit))));
    return 0;
  } catch {
    console.error('Could not list CI repair candidates from the existing database.');
    return 1;
  }
}
