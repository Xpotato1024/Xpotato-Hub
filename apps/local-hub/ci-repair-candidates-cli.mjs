import { closeSync, constants, fstatSync, lstatSync, mkdtempSync, openSync, readSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { listCiRepairCandidates } from './ci-repair-candidates.mjs';

export const ciRepairCandidatesUsage = '<database-path> [limit (1-100)]';

const maxExportBytes = 256n * 1024n * 1024n;
const sqliteSignature = Buffer.from('SQLite format 3\0');

function assertNoSourceSidecars(path) {
  for (const suffix of ['-wal', '-shm', '-journal']) {
    if (lstatSync(`${path}${suffix}`, { throwIfNoEntry: false }) !== undefined) {
      throw new Error('Source has a SQLite sidecar.');
    }
  }
}

function sameSourceFile(before, after) {
  return after.isFile() && before.dev === after.dev && before.ino === after.ino &&
    before.size === after.size && before.mtimeNs === after.mtimeNs &&
    before.ctimeNs === after.ctimeNs;
}

function copyStandaloneExport(path, destination) {
  assertNoSourceSidecars(path);
  const before = lstatSync(path, { bigint: true });
  if (!before.isFile() || before.size < 100n || before.size > maxExportBytes) {
    throw new Error('Source is outside the supported file type or size.');
  }
  const source = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  try {
    if (!sameSourceFile(before, fstatSync(source, { bigint: true }))) {
      throw new Error('Source changed before copying.');
    }
    const target = openSync(destination, 'wx', 0o600);
    try {
      const buffer = Buffer.alloc(64 * 1024);
      let remaining = Number(before.size);
      while (remaining > 0) {
        const length = Math.min(remaining, buffer.length);
        let filled = 0;
        while (filled < length) {
          const count = readSync(source, buffer, filled, length - filled, null);
          if (count === 0) throw new Error('Source ended during copying.');
          filled += count;
        }
        if (remaining === Number(before.size) && (
          !buffer.subarray(0, 16).equals(sqliteSignature) || buffer[18] !== 1 || buffer[19] !== 1)) {
          throw new Error('Source does not have a SQLite rollback-mode header.');
        }
        writeFileSync(target, buffer.subarray(0, length));
        remaining -= length;
      }
    } finally {
      closeSync(target);
    }
    assertNoSourceSidecars(path);
    if (!sameSourceFile(before, fstatSync(source, { bigint: true })) ||
        !sameSourceFile(before, lstatSync(path, { bigint: true }))) {
      throw new Error('Source changed during copying.');
    }
  } finally {
    closeSync(source);
  }
}

export function runCiRepairCandidates(args, {
  command = 'node apps/local-hub/list-ci-repair-candidates.mjs',
} = {}) {
  const [path, limit, ...extra] = args;
  if (!path || path.startsWith('-') || path === ':memory:' || /^file:/i.test(path) ||
      extra.length || (limit !== undefined && !/^(?:[1-9][0-9]?|100)$/.test(limit))) {
    console.error(`Usage: ${command} ${ciRepairCandidatesUsage}`);
    return 2;
  }

  try {
    const scratch = mkdtempSync(resolve(tmpdir(), 'hub-ci-repair-candidates-'));
    let rows;
    try {
      const copy = join(scratch, 'export.sqlite');
      copyStandaloneExport(path, copy);
      const db = new DatabaseSync(copy, { readOnly: true });
      try {
        rows = listCiRepairCandidates(db, limit === undefined ? undefined : Number(limit));
      } finally {
        db.close();
      }
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
    console.log(JSON.stringify(rows));
    return 0;
  } catch {
    console.error('Could not list CI repair candidates from the existing database.');
    return 1;
  }
}
