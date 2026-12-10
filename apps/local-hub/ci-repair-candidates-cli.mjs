import { DatabaseSync } from 'node:sqlite';
import { listCiRepairCandidates } from './ci-repair-candidates.mjs';

export const ciRepairCandidatesUsage = '<database-path> [limit (1-100)]';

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
    const db = new DatabaseSync(path, { readOnly: true });
    let rows;
    try {
      rows = listCiRepairCandidates(db, limit === undefined ? undefined : Number(limit));
    } finally {
      db.close();
    }
    console.log(JSON.stringify(rows));
    return 0;
  } catch {
    console.error('Could not list CI repair candidates from the existing database.');
    return 1;
  }
}
