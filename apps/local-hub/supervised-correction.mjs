import { createHash } from 'node:crypto';
import { closeSync, constants, fstatSync, fsyncSync, lstatSync, openSync, readSync, realpathSync, writeSync } from 'node:fs';
import { isAbsolute, join, normalize } from 'node:path';
import { CORRECTION_FILE, createCorrectionInspection } from '../local-runner/git-preflight.mjs';
import { decideCorrectionRevision, sameCorrectionBinding } from './correction-revision.mjs';

export const CORRECTION_PROFILE = 'local-verification-text-v1';
const before = Buffer.from('This is teh verification text.\n');
const after = Buffer.from('This is the verification text.\n');

const version = stat => [stat.dev, stat.ino, stat.nlink, stat.size, stat.mtimeNs, stat.ctimeNs].join(':');

export function createSupervisedCorrection({ checkout, executable, repositoryId }) {
  if (typeof checkout !== 'string' || !isAbsolute(checkout) ||
      typeof repositoryId !== 'string' || !/^[1-9][0-9]{0,19}$/.test(repositoryId)) {
    throw new Error('検証用 checkout の絶対パスとリポジトリ ID を指定してください');
  }
  checkout = normalize(checkout);
  const path = join(checkout, CORRECTION_FILE);
  const inspect = createCorrectionInspection({ executable, checkouts: { verification: checkout } });
  const observe = binding => inspect({ scope: { repoId: 'verification' }, expectedSha: binding.headSha });
  const checkFile = (fd, expected) => {
    const stat = fstatSync(fd, { bigint: true });
    if (!stat.isFile() || stat.nlink !== 1n || stat.ino === 0n || stat.size !== BigInt(expected.length) ||
        path !== normalize(realpathSync.native(path)) ||
        version(stat) !== version(lstatSync(path, { bigint: true }))) return false;
    const buffer = Buffer.alloc(expected.length);
    return readSync(fd, buffer, 0, buffer.length, 0) === buffer.length && buffer.equals(expected) &&
      version(stat) === version(fstatSync(fd, { bigint: true }));
  };

  return {
    repositoryId,
    async execute(binding, readCurrent) {
      let fd;
      let writeAttempted = false;
      try {
        const first = await observe(binding);
        if (first.status !== 'matched') return { status: 'blocked', reason: 'checkout-preflight' };
        if (!lstatSync(path).isFile() || path !== normalize(realpathSync.native(path))) {
          return { status: 'blocked', reason: 'fixture-text' };
        }
        fd = openSync(path, constants.O_RDWR | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
        if (!checkFile(fd, before)) return { status: 'blocked', reason: 'fixture-text' };
        const current = await readCurrent();
        const measurement = { ...(await observe(binding)), binding };
        if (!current.fresh() || decideCorrectionRevision({
          assigned: binding, current: current.binding, unresolved: [], measurement,
        }) !== 'ready') {
          return { status: 'blocked', reason: 'stale-revision' };
        }
        if (!checkFile(fd, before)) return { status: 'blocked', reason: 'fixture-text' };
        writeAttempted = true;
        if (writeSync(fd, after, 0, after.length, 0) !== after.length) throw new Error('short write');
        fsyncSync(fd);
        let reviewed;
        try {
          reviewed = await readCurrent();
        } catch {
          return { status: 'needs-reconciliation', reason: 'post-edit-review-unavailable' };
        }
        if (!sameCorrectionBinding(binding, reviewed.binding)) {
          return { status: 'needs-reconciliation', reason: 'post-edit-review-unavailable' };
        }
        const post = await observe(binding);
        if (post.status !== 'dirty' || !post.patch || !checkFile(fd, after)) {
          return { status: 'needs-reconciliation', reason: 'post-edit-verification' };
        }
        return { status: 'verified', fresh: reviewed.fresh, evidence: {
          profile: CORRECTION_PROFILE, binding, preEditHeadSha: measurement.headSha, changedPaths: [CORRECTION_FILE],
          diffSha256: createHash('sha256').update(post.patch, 'utf8').digest('hex'),
          tests: ['clean-pre-edit-head', 'verification-text-exact-bytes', 'only-allowed-unstaged-git-diff'],
        } };
      } catch {
        return { status: writeAttempted ? 'needs-reconciliation' : 'blocked', reason: 'verification-unavailable' };
      } finally {
        if (fd !== undefined) closeSync(fd);
      }
    },
  };
}
