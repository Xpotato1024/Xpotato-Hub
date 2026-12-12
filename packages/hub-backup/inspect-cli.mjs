import { Buffer } from 'node:buffer';
import { inspectBackup, isBackupId, MAX_BYTES } from './index.mjs';

export async function runInspectBackup(args, {
  command = 'node scripts/inspect-backup.mjs', stdin = process.stdin,
  stdout = process.stdout, stderr = process.stderr,
} = {}) {
  const fail = message => {
    stderr.write(`${message}\n`);
    return 1;
  };
  const [expectedWorkspaceId] = args;
  if (args.length !== 1 || !isBackupId(expectedWorkspaceId)) {
    return fail(`Usage: ${command} WORKSPACE_ID`);
  }
  if (stdin.isTTY) return fail('Pipe backup bytes to stdin.');

  const bytes = Buffer.alloc(MAX_BYTES);
  let length = 0;
  try {
    for await (const chunk of stdin) {
      if (!(chunk instanceof Uint8Array)) return fail('Backup inspection requires raw bytes on stdin.');
      if (chunk.byteLength > MAX_BYTES - length) return fail('Backup input exceeds the byte limit.');
      bytes.set(chunk, length);
      length += chunk.byteLength;
    }
  } catch {
    return fail('Could not read backup bytes from stdin.');
  }
  if (length === 0) return fail('No backup bytes were received on stdin.');

  let text;
  try {
    // Keep the BOM visible to the canonical JSON check.
    text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes.subarray(0, length));
  } catch {
    return fail('Backup inspection requires valid UTF-8.');
  }

  let summary;
  try {
    summary = inspectBackup(text, expectedWorkspaceId);
  } catch {
    return fail('Backup failed contract validation.');
  }
  if (summary === null) return fail('Backup does not match the expected workspace.');
  stdout.write(`${JSON.stringify(summary)}\n`);
  return 0;
}
