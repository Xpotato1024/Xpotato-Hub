import { createHash } from 'node:crypto';

export const CORRECTION_PROFILE = 'operator-text-correction-v1';
export const SOURCE_CORRECTION_DIFF_KIND = 'source-correction-diff-v1';
export const MAX_SOURCE_CORRECTION_DIFF_BYTES = 64 * 1024;

const sha256 = value => createHash('sha256').update(value).digest('hex');

export function sourceCorrectionDiffEvidence(bytes, kind) {
  if (!Buffer.isBuffer(bytes) || bytes.length === 0) return null;
  // A pending legacy attempt must reproduce the evidence already saved in the ledger.
  if (kind === undefined) return { diffSha256: sha256(bytes.toString('utf8')) };
  if (kind !== SOURCE_CORRECTION_DIFF_KIND || bytes.length > MAX_SOURCE_CORRECTION_DIFF_BYTES) return null;
  const diffSha256 = sha256(bytes);
  return {
    diffSha256,
    diffArtifact: { kind, byteLength: bytes.length, sha256: diffSha256 },
  };
}
