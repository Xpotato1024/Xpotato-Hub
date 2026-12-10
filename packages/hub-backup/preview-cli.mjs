import { Buffer } from 'node:buffer';
import { MAX_BYTES } from './index.mjs';
import { previewRestore } from './rehearsal-plan.mjs';

const usage = 'Usage: xpotato-hub.exe backup preview WORKSPACE_ID';
const previewDiagnostics = new Map([
  ['Restore preview requires valid UTF-8', 'Backup preview requires valid UTF-8.'],
  ['Backup failed contract validation', 'Backup failed contract validation.'],
  ['Backup does not match the expected workspace', 'Backup does not match the expected workspace.'],
]);

/**
 * Verify an export and its workspace ID using only pre-read stdin bytes.
 * The summary covers contract integrity and counts. It does not attest to
 * source authenticity or the readiness of a live restore target.
 */
export async function runBackupPreview(args, { stdin, stdout, stderr }) {
  const fail = message => {
    stderr.write(`${message}\n`);
    return 1;
  };
  const [command, expectedWorkspaceId] = args;
  if (args.length !== 2 || command !== 'preview' || !expectedWorkspaceId ||
      expectedWorkspaceId.startsWith('-')) {
    return fail(usage);
  }
  if (stdin.isTTY) return fail('Pipe backup bytes to stdin.');

  const bytes = Buffer.alloc(MAX_BYTES);
  let length = 0;
  try {
    for await (const chunk of stdin) {
      if (!(chunk instanceof Uint8Array)) return fail('Backup preview requires raw bytes on stdin.');
      if (chunk.byteLength > MAX_BYTES - length) {
        return fail('Backup input exceeds the byte limit.');
      }
      bytes.set(chunk, length);
      length += chunk.byteLength;
    }
  } catch {
    return fail('Could not read backup bytes from stdin.');
  }
  if (length === 0) return fail('No backup bytes were received on stdin.');

  let summary;
  try {
    summary = await previewRestore(bytes.subarray(0, length), { expectedWorkspaceId });
  } catch (error) {
    return fail(previewDiagnostics.get(error?.message) ?? 'Could not verify backup.');
  }
  stdout.write(`${JSON.stringify(summary)}\n`);
  return 0;
}
