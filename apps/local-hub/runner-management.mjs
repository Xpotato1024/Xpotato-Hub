import { lstatSync, openSync, readSync, closeSync, realpathSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { encodeResult, expectedAnswer, SCOPE, validId } from '../local-runner/protocol.mjs';
import { REVIEW_PROFILE, REVIEW_SCOPE } from '../local-runner/document-review.mjs';
import { GIT_PROFILE, gitScope } from '../local-runner/git-contract.mjs';
import { deviceLimit, localPath, readDeviceProfiles } from './device-profiles.mjs';

export const runnerProjects = Object.freeze([
  { id: SCOPE.projectId, name: '合成試験' },
  { id: REVIEW_SCOPE.projectId, name: '文書レビュー' },
  { id: gitScope().projectId, name: '開発支援' },
  { id: 'unclassified', name: 'プロジェクト不明' },
]);

const workLimit = 6;
const maxSnapshotBytes = 16 * 1024 * 1024;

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

function projectOf(brief) {
  if (brief === REVIEW_PROFILE) return REVIEW_SCOPE.projectId;
  if (brief === GIT_PROFILE) return gitScope().projectId;
  try {
    expectedAnswer(brief);
    return SCOPE.projectId;
  } catch {
    return 'unclassified';
  }
}

function arithmeticAnswer(brief, storedResult) {
  if (typeof storedResult !== 'string') return undefined;
  try {
    const result = JSON.parse(storedResult);
    if (result?.status !== 'completed') return undefined;
    encodeResult(result, brief);
    return result.answer;
  } catch {
    return undefined;
  }
}

function configuredEndpoint(name, profile) {
  return { name, profile, registration: null, lastActivityAt: null, workTruncated: false, work: [] };
}

export function projectRunnerSnapshot(db, projectIds = runnerProjects.map(project => project.id),
  profiles = new Map(), now = Date.now()) {
  const runnerColumns = new Set(db.prepare('PRAGMA table_info(runners)').all().map(column => column.name));
  const certUntil = runnerColumns.has('cert_until')
    ? "CASE WHEN state = 'active' AND cert_until BETWEEN 0 AND 8640000000000000 THEN cert_until END"
    : 'NULL';
  const endpoints = db.prepare(`
    SELECT runner AS name, state AS registration, ${certUntil} AS certUntil FROM runners ORDER BY runner LIMIT ?
  `).all(deviceLimit + 1);
  const registrations = new Map(endpoints.map(row => [row.name, row]));
  const names = [...new Set([...registrations.keys(), ...profiles.keys()])].sort();
  const columns = new Set(db.prepare('PRAGMA table_info(tasks)').all().map(column => column.name));
  const presence = column => columns.has(column) ? `${column} IS NOT NULL` : '0';
  const storedResult = columns.has('result')
    ? "CASE WHEN completed_at IS NOT NULL AND typeof(result) = 'text' THEN result END"
    : 'NULL';
  db.function('runner_project', { deterministic: true }, projectOf);
  const activity = db.prepare(`
    SELECT MAX(MAX(COALESCE(started_at, -1), COALESCE(completed_at, -1))) AS lastActivityAt
    FROM tasks WHERE runner = ?
  `);
  const assignedWork = db.prepare(`
    SELECT work_id AS id, started_at AS startedAt, completed_at AS completedAt, runner_project(brief) AS projectId,
      brief, ${storedResult} AS storedResult,
      CASE WHEN completed_at IS NOT NULL THEN 'completed'
        WHEN ${presence('reconciliation')} THEN 'reconciled'
        WHEN ${presence('expired_at_ms')} THEN 'expired'
        WHEN started_at IS NOT NULL THEN 'started'
        ELSE 'assigned' END AS state
    FROM tasks WHERE runner = ? AND runner_project(brief) IN (${projectIds.map(() => '?').join(',')})
    ORDER BY state NOT IN ('started', 'assigned'), completed_at DESC, work_id LIMIT ?
  `);
  const recordedAt = value => Number.isSafeInteger(value) && value >= 0 && value <= 8.64e15 ? value : null;

  return {
    status: 'snapshot',
    projects: runnerProjects,
    endpointsTruncated: names.length > deviceLimit,
    endpoints: names.slice(0, deviceLimit).map(name => {
      const profile = profiles.get(name);
      const row = registrations.get(name);
      if (!row) return configuredEndpoint(name, profile);
      const { registration, certUntil } = row;
      if (!validId(name) || !['pending', 'active', 'revoked'].includes(registration)) {
        throw new Error('Invalid Runner registration record');
      }
      const rows = assignedWork.all(name, ...projectIds, workLimit + 1);
      const work = rows.slice(0, workLimit).map(({ id, startedAt, completedAt, projectId, state, brief, storedResult }) => {
        if (!validId(id)) throw new Error('Invalid Runner work ID');
        const started = recordedAt(startedAt);
        const completed = recordedAt(completedAt);
        const elapsed = state === 'completed' && started !== null && completed !== null
          ? completed - started : undefined;
        const answer = completed !== null && projectId === SCOPE.projectId
          ? arithmeticAnswer(brief, storedResult) : undefined;
        return { id, projectId, state, startedAt: started, completedAt: completed,
          ...(Number.isSafeInteger(elapsed) && elapsed >= 0 && { recordedElapsedMs: elapsed }),
          ...(answer !== undefined && { recordedAnswer: answer }) };
      });
      const { lastActivityAt } = activity.get(name);
      const deadline = recordedAt(certUntil);
      return { name, registration, lastActivityAt: recordedAt(lastActivityAt), workTruncated: rows.length > workLimit, work,
        ...(registration === 'active' && deadline !== null && deadline <= now && { certificateExpired: true }),
        // A current Runner certificate establishes transport eligibility only.
        // The Codex arithmetic path supplies a result, not provider observation.
        ...(registration === 'active' && deadline !== null && deadline > now &&
          { aiWorkerObservation: 'unconnected' }),
        ...(profile && { profile }) };
    }),
  };
}

export async function readRunnerSnapshot(path, projectIds, profilePath) {
  const { profiles, ...profileNotice } = readDeviceProfiles(profilePath);
  const offline = status => ({
    status, ...profileNotice,
    ...(profiles.size && {
      projects: runnerProjects, endpointsTruncated: false,
      endpoints: [...profiles.keys()].sort().map(name => configuredEndpoint(name, profiles.get(name))),
    }),
  });
  if (path === undefined) return offline('not-configured');
  try {
    const uri = snapshotUri(path);
    const { DatabaseSync } = await import('node:sqlite');
    const db = new DatabaseSync(uri, { readOnly: true });
    try {
      db.exec('PRAGMA trusted_schema = OFF; PRAGMA query_only = ON; PRAGMA temp_store = MEMORY;');
      return { ...projectRunnerSnapshot(db, projectIds, profiles), ...profileNotice };
    } finally {
      db.close();
    }
  } catch {
    return offline('unavailable');
  }
}


export async function projectEndpointObservationCounts(snapshot, readCounts) {
  if (!Array.isArray(snapshot.endpoints)) return snapshot;
  const eligible = snapshot.endpoints.filter(row => validId(row.name) && row.registration !== 'revoked'
    && row.registration !== 'pending' && row.certificateExpired !== true).map(row => row.name);
  const eligibleNames = new Set(eligible);
  let counts;
  if (eligible.length && typeof readCounts === 'function') {
    try { counts = await readCounts(eligible); } catch { /* unavailable is not zero */ }
  }
  return { ...snapshot, endpoints:snapshot.endpoints.map(row => {
    const observed = eligibleNames.has(row.name) && counts instanceof Map ? counts.get(row.name) : undefined;
    const { activeObservedGitJobs, lastGitObservationAtMs } = observed ?? {};
    if (!Number.isSafeInteger(activeObservedGitJobs) || activeObservedGitJobs < 0 || activeObservedGitJobs > 128 ||
        !Number.isSafeInteger(lastGitObservationAtMs) || lastGitObservationAtMs < 0 || lastGitObservationAtMs > 8.64e15) {
      return { ...row, activeObservedGitJobs: null, lastGitObservationAtMs: null };
    }
    return { ...row, activeObservedGitJobs, lastGitObservationAtMs };
  }) };
}
