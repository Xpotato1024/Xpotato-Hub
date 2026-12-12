import { createHash } from 'node:crypto';
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, realpathSync } from 'node:fs';
import { isAbsolute, join, normalize } from 'node:path';
import { createCorrectionInspection } from '../local-runner/git-preflight.mjs';
import { CORRECTION_PROFILE, SOURCE_CORRECTION_DIFF_KIND, sourceCorrectionDiffEvidence } from '../local-runner/source-correction.mjs';

export { CORRECTION_PROFILE };
const maxBytes = 16 * 1024;
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
const version = stat => [stat.dev, stat.ino, stat.nlink, stat.size, stat.mtimeNs, stat.ctimeNs].join(':');

function readText(path) {
  const before = lstatSync(path, { bigint: true });
  if (!before.isFile() || before.nlink !== 1n || before.ino === 0n || before.size > BigInt(maxBytes) ||
      path !== normalize(realpathSync.native(path))) throw new Error('Unsupported correction file');
  const fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  try {
    const buffer = Buffer.alloc(maxBytes + 1);
    const length = readSync(fd, buffer, 0, buffer.length, 0);
    if (BigInt(length) !== before.size || version(before) !== version(fstatSync(fd, { bigint: true })) ||
        version(before) !== version(lstatSync(path, { bigint: true }))) throw new Error('Correction file changed');
    const bytes = buffer.subarray(0, length);
    const decoded = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
    if (/[^\P{Cc}\t\n]|^\uFEFF/u.test(decoded)) throw new Error('Expected UTF-8 text with LF');
    return { digest: sha256(bytes), version: version(before) };
  } finally {
    closeSync(fd);
  }
}

export function createSupervisedCorrection({ checkout, executable, repositoryId, file, expectedSha256 }) {
  if (typeof checkout !== 'string' || !isAbsolute(checkout) ||
      typeof repositoryId !== 'string' || !/^[1-9][0-9]{0,19}$/.test(repositoryId) ||
      typeof expectedSha256 !== 'string' || !/^[a-f0-9]{64}$/.test(expectedSha256)) {
    throw new Error('専用 checkout の絶対パス、リポジトリ ID、期待するファイルの SHA-256 を指定してください');
  }
  const inspect = createCorrectionInspection({ executable, checkouts: { correction: checkout } }, file);
  const path = join(checkout, file);
  async function measure(binding) {
    try {
      const before = readText(path);
      const git = await inspect({ scope: { repoId: 'correction' }, expectedSha: binding.headSha });
      if (git.status === 'error' || before.version !== readText(path).version) return null;
      const policy = sha256(JSON.stringify([git.identity, repositoryId, file, expectedSha256]));
      return { git, before, policy };
    } catch {
      return null;
    }
  }
  return {
    repositoryId,
    async prepare(binding) {
      const measured = await measure(binding);
      if (measured?.git.status !== 'matched' || measured.before.digest === expectedSha256) return null;
      return { policy: measured.policy, file, preEditHeadSha: measured.git.headSha, preEditSha256: measured.before.digest,
        diffArtifactKind: SOURCE_CORRECTION_DIFF_KIND };
    },
    async verify(binding, start) {
      const measured = await measure(binding);
      if (!measured || measured.policy !== start.policy || measured.git.status !== 'dirty' ||
          measured.before.digest !== expectedSha256) return null;
      const diffEvidence = sourceCorrectionDiffEvidence(measured.git.patch, start.diffArtifactKind);
      if (!diffEvidence) return null;
      return {
        profile: CORRECTION_PROFILE, binding, preEditHeadSha: start.preEditHeadSha, changedPaths: [file],
        ...diffEvidence, fileSha256: measured.before.digest,
        tests: [
          { name: 'clean-pre-edit-head', status: 'passed' },
          { name: 'expected-file-bytes', status: 'passed' },
          { name: 'only-allowed-unstaged-git-diff', status: 'passed' },
        ],
      };
    },
  };
}
