import { TextDecoder } from 'node:util';
import { decodeBackup, MAX_BYTES } from './index.mjs';

/**
 * Preview pre-read UTF-8 bytes (Uint8Array or Buffer), up to the v1 limit of
 * 256 KiB. Pass the expected export workspace ID to require an exact match.
 *
 * Contract validation covers schema, canonical JSON, and digest integrity.
 * Source authenticity and live restore target readiness are outside its scope.
 */
export async function previewRestore(bytes, { expectedWorkspaceId } = {}) {
  if (!(bytes instanceof Uint8Array)) {
    throw new TypeError('Restore preview requires pre-read bytes');
  }
  if (bytes.byteLength > MAX_BYTES) {
    throw new Error('Restore preview exceeds 256 KiB');
  }

  let text;
  try {
    // Preserve a BOM so the backup contract rejects it as noncanonical.
    text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    throw new Error('Restore preview requires valid UTF-8');
  }

  let backup;
  try {
    backup = decodeBackup(text);
  } catch {
    // JSON parse diagnostics can contain excerpts from the input.
    throw new Error('Backup failed contract validation');
  }

  const { version, payload } = backup;
  const scopeChecked = expectedWorkspaceId !== undefined;
  if (scopeChecked && payload.workspaceId !== expectedWorkspaceId) {
    throw new Error('Backup does not match the expected workspace');
  }

  return {
    version,
    counts: {
      claims: payload.claimIds.length,
      approvals: payload.approvals.length,
      journal: payload.journal.length,
    },
    validation: {
      contract: 'verified',
      workspaceScope: scopeChecked ? 'matched' : 'unchecked',
    },
  };
}
