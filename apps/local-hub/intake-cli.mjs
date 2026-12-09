import { lstatSync, realpathSync } from 'node:fs';
import { isAbsolute, join, parse, resolve } from 'node:path';
import { validateCapture } from './intake-core.mjs';
import { listIntakeSelfNotes, lookupIntakeSelfNote, openIntakeStore } from './intake-store.mjs';

// This is a local owner command. The operator supplies an existing local
// directory protected by the owner's OS permissions, including Windows ACLs.
const actor = { actorId: 'local-owner', scopeId: 'inbox:personal' };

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

async function dispatch([action, directory, id, ...extra], { command, stdin, stdout, stderr }) {
  if (!directory || extra.length || !['capture', 'get', 'list'].includes(action) ||
      (action === 'list' ? id !== undefined && !/^[a-f0-9]{64}$/.test(id) : !id)) {
    stderr.write(`${command} capture PRIVATE_DIR COMMAND_ID | get PRIVATE_DIR CANDIDATE_ID | list PRIVATE_DIR [AFTER_ID]\n`);
    return 2;
  }
  if (action === 'list') {
    const page = listIntakeSelfNotes(databasePath(directory), actor, id);
    stdout.write(JSON.stringify(page) + '\n');
    return 0;
  }
  if (action === 'get') {
    if (!/^[a-f0-9]{64}$/.test(id)) {
      stderr.write('invalid-intake-lookup\n');
      return 2;
    }
    const saved = lookupIntakeSelfNote(databasePath(directory), { ...actor, candidateId: id });
    if (!saved) {
      stderr.write('intake-candidate-not-found\n');
      return 1;
    }
    stdout.write(JSON.stringify(saved) + '\n');
    return 0;
  }

  const note = validateCapture({
    ...actor, commandId: id, kind: 'self-note', text: await readNote(stdin), sourceRef: null,
  });
  const store = openIntakeStore(databasePath(directory));
  try {
    stdout.write(JSON.stringify(store.capture(note)) + '\n');
    return 0;
  } finally {
    store.close();
  }
}

// Call only from an owner-invoked local CLI. The caller owns the streams and
// decides how to apply the returned exit code.
export async function runTaskIntake(args, {
  command, stdin = process.stdin, stdout = process.stdout, stderr = process.stderr,
}) {
  try {
    return await dispatch(args, { command, stdin, stdout, stderr });
  } catch (error) {
    const message = error.status === 400 || error.status === 409 ? error.message : 'intake-store-unavailable';
    stderr.write(message + '\n');
    return error.status === 400 ? 2 : 1;
  }
}
