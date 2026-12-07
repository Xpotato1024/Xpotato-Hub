import { lstatSync, openSync, readSync, closeSync, realpathSync } from 'node:fs';
import { isAbsolute } from 'node:path';
import { pathToFileURL } from 'node:url';
import { validId } from '../local-runner/protocol.mjs';

const endpointLimit = 30;
const workLimit = 6;
const maxSnapshotBytes = 16 * 1024 * 1024;
const localPath = path => typeof path === 'string' && isAbsolute(path)
  && (process.platform !== 'win32' || /^[a-z]:[\\/]/i.test(path) && !path.slice(2).includes(':'))
  && !path.startsWith('//');

function snapshotUri(path) {
  if (!localPath(path)) throw new Error('Expected an absolute local snapshot path');
  const resolved = realpathSync(path);
  if (!localPath(resolved)) throw new Error('Expected a local snapshot file');
  const info = lstatSync(resolved);
  if (!info.isFile() || info.size > maxSnapshotBytes) {
    throw new Error('Expected a bounded local snapshot file');
  }
  for (const suffix of ['-wal', '-shm', '-journal']) {
    if (lstatSync(resolved + suffix, { throwIfNoEntry: false })) throw new Error('Unexpected SQLite sidecar');
  }
  const fd = openSync(resolved, 'r');
  try {
    const header = Buffer.alloc(20);
    if (readSync(fd, header, 0, header.length, 0) !== header.length
      || header.toString('ascii', 0, 16) !== 'SQLite format 3\0' || header[18] !== 1 || header[19] !== 1) {
      throw new Error('Expected a standalone rollback-mode SQLite snapshot');
    }
  } finally {
    closeSync(fd);
  }
  // The configured copy is a closed, standalone snapshot. Immutable mode avoids journal/SHM activity.
  return pathToFileURL(resolved).href + '?mode=ro&immutable=1';
}

export function projectRunnerSnapshot(db) {
  const endpoints = db.prepare(`
    SELECT runner AS name, state AS registration FROM runners ORDER BY runner LIMIT ?
  `).all(endpointLimit + 1);
  const assignedWork = db.prepare(`
    SELECT work_id AS id, started_at AS startedAt, completed_at AS completedAt,
      MAX(MAX(COALESCE(started_at, -1), COALESCE(completed_at, -1))) OVER () AS lastActivityAt
    FROM tasks WHERE runner = ?
    ORDER BY completed_at IS NOT NULL, completed_at DESC, work_id LIMIT ?
  `);
  const recordedAt = value => Number.isSafeInteger(value) && value >= 0 && value <= 8.64e15 ? value : null;

  return {
    status: 'snapshot',
    endpointsTruncated: endpoints.length > endpointLimit,
    endpoints: endpoints.slice(0, endpointLimit).map(({ name, registration }) => {
      if (!validId(name) || !['pending', 'active', 'revoked'].includes(registration)) {
        throw new Error('Invalid Runner registration record');
      }
      const rows = assignedWork.all(name, workLimit + 1);
      const work = rows.slice(0, workLimit).map(({ id, startedAt, completedAt }) => {
        if (!validId(id)) throw new Error('Invalid Runner work ID');
        return { id, startedAt: recordedAt(startedAt), completedAt: recordedAt(completedAt) };
      });
      return { name, registration, lastActivityAt: recordedAt(rows[0]?.lastActivityAt), workTruncated: rows.length > workLimit, work };
    }),
  };
}

export async function readRunnerSnapshot(path) {
  if (path === undefined) return { status: 'not-configured' };
  try {
    const uri = snapshotUri(path);
    const { DatabaseSync } = await import('node:sqlite');
    const db = new DatabaseSync(uri, { readOnly: true });
    try {
      db.exec('PRAGMA trusted_schema = OFF; PRAGMA query_only = ON; PRAGMA temp_store = MEMORY;');
      return projectRunnerSnapshot(db);
    } finally {
      db.close();
    }
  } catch {
    return { status: 'unavailable' };
  }
}
