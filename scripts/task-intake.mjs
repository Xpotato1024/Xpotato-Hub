import { lstatSync, realpathSync } from 'node:fs';
import { isAbsolute, join, parse, resolve } from 'node:path';
import { validateCapture } from '../apps/local-hub/intake-core.mjs';
import { lookupIntakeSelfNote, openIntakeStore } from '../apps/local-hub/intake-store.mjs';

// This is a local owner command. The operator supplies an existing local
// directory protected by the owner's OS permissions, including Windows ACLs.
const actor = { actorId: 'local-owner', scopeId: 'inbox:personal' };
const usage = 'node scripts/task-intake.mjs capture PRIVATE_DIR COMMAND_ID | get PRIVATE_DIR CANDIDATE_ID';

function databasePath(directory) {
  if (!isAbsolute(directory) || (process.platform === 'win32' && !/^[A-Za-z]:[\\/][^:]*$/.test(directory))) {
    throw new Error('invalid-directory');
  }
  const path = resolve(directory);
  const entry = lstatSync(path);
  if (path === parse(path).root || !entry.isDirectory() || realpathSync.native(path) !== path ||
      (process.getuid && (entry.uid !== process.getuid() || (entry.mode & 0o077) !== 0))) {
    throw new Error('invalid-directory');
  }
  const database = join(path, 'intake.sqlite');
  const file = lstatSync(database, { throwIfNoEntry: false });
  if (file && (!file.isFile() || file.nlink !== 1 ||
      (process.getuid && (file.uid !== process.getuid() || (file.mode & 0o077) !== 0)))) {
    throw new Error('invalid-database');
  }
  return database;
}

async function readNote(input) {
  const chunks = [];
  let size = 0;
  // Up to 500 bytes for the note and two for a terminal CRLF.
  for await (const chunk of input) {
    size += chunk.length;
    if (size > 502) return null;
    chunks.push(chunk);
  }
  try {
    const decoded = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(Buffer.concat(chunks));
    return decoded.replace(/\r?\n$/, '');
  } catch {
    return null;
  }
}

async function main([action, directory, id, ...extra]) {
  if (!directory || !id || extra.length || !['capture', 'get'].includes(action)) {
    process.stderr.write(usage + '\n');
    return 2;
  }
  if (action === 'get') {
    if (!/^[a-f0-9]{64}$/.test(id)) {
      process.stderr.write('invalid-intake-lookup\n');
      return 2;
    }
    const saved = lookupIntakeSelfNote(databasePath(directory), { ...actor, candidateId: id });
    if (!saved) {
      process.stderr.write('intake-candidate-not-found\n');
      return 1;
    }
    process.stdout.write(JSON.stringify(saved) + '\n');
    return 0;
  }

  const note = validateCapture({
    ...actor, commandId: id, kind: 'self-note', text: await readNote(process.stdin), sourceRef: null,
  });
  const store = openIntakeStore(databasePath(directory));
  try {
    process.stdout.write(JSON.stringify(store.capture(note)) + '\n');
    return 0;
  } finally {
    store.close();
  }
}

try {
  process.exitCode = await main(process.argv.slice(2));
} catch (error) {
  const message = error.status === 400 || error.status === 409 ? error.message : 'intake-store-unavailable';
  process.stderr.write(message + '\n');
  process.exitCode = error.status === 400 ? 2 : 1;
}
