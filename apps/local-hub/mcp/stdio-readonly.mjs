import { realpathSync } from 'node:fs';
import { realpath, stat } from 'node:fs/promises';
import { isAbsolute } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createDispatcher } from './server.mjs';
import { createSession, isAgentId, parseError } from './stdio-readonly-session.mjs';

const maxFrameBytes = 64 * 1024;
const maxTaskIds = 128;
const usage = 'Usage: node stdio-readonly.mjs --data <absolute existing file> --task-id <exact ID> [--task-id <exact ID> ...] [--agent-id <stable lowercase ID>]';

function readOptions(argv) {
  let dataPath;
  let agentId;
  const taskIds = new Set();
  for (let i = 0; i < argv.length; i += 2) {
    const [option, value] = [argv[i], argv[i + 1]];
    if (!value || value.startsWith('--')) throw new Error('Expected option value');
    if (option === '--data' && dataPath === undefined) {
      dataPath = value;
    } else if (option === '--task-id' && value.trim() === value && value.length <= 80 &&
               !value.includes('*') && !/[\u0000-\u001f\u007f]/u.test(value)) {
      taskIds.add(value);
    } else if (option === '--agent-id' && agentId === undefined && isAgentId(value)) {
      agentId = value;
    } else {
      throw new Error('Invalid option');
    }
  }
  // On Windows, isAbsolute also accepts paths rooted on an implicit drive.
  if (!dataPath || !isAbsolute(dataPath) ||
      (process.platform === 'win32' && !/^[a-z]:[\\/][^:]*$/i.test(dataPath)) ||
      taskIds.size === 0 || taskIds.size > maxTaskIds) {
    throw new Error('Explicit data path and task IDs required');
  }
  return { dataPath, taskIds: [...taskIds], agentId };
}

async function serve(receive) {
  const frame = Buffer.allocUnsafe(maxFrameBytes);
  const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
  let length = 0;
  let oversized = false;

  function write(message) {
    return new Promise((resolve, reject) => {
      process.stdout.write(`${JSON.stringify(message)}\n`, error => error ? reject(error) : resolve());
    });
  }

  async function handleFrame() {
    let message;
    try {
      if (oversized) throw new Error('Frame too large');
      message = JSON.parse(decoder.decode(frame.subarray(0, length)));
    } catch {
      await write(parseError());
      return;
    }
    const response = await receive(message);
    if (response !== undefined) await write(response);
  }

  for await (const chunk of process.stdin) {
    let start = 0;
    while (start < chunk.length) {
      const newline = chunk.indexOf(0x0a, start);
      const end = newline === -1 ? chunk.length : newline;
      if (end - start > maxFrameBytes - length) oversized = true;
      if (!oversized) {
        chunk.copy(frame, length, start, end);
        length += end - start;
      }
      if (newline === -1) break;
      await handleFrame();
      length = 0;
      oversized = false;
      start = newline + 1;
    }
  }
  if (length > 0 || oversized) await write(parseError());
}

export async function runReadOnlyStdio(argv) {
  let options;
  let dataPath;
  try {
    options = readOptions(argv);
    dataPath = await realpath(options.dataPath);
    if (!(await stat(dataPath)).isFile()) throw new Error('Expected a regular file');
  } catch {
    process.stderr.write(`An existing data file and 1–${maxTaskIds} explicit task IDs are required.\n${usage}\n`);
    process.exitCode = 1;
    return;
  }

  const dispatch = createDispatcher({ dataPath });
  const receive = createSession({
    taskIds: options.taskIds,
    agentId: options.agentId,
    async dispatch(message, actor) {
      if (await realpath(dataPath) !== dataPath || !(await stat(dataPath)).isFile()) {
        throw new Error('Configured data file unavailable');
      }
      return dispatch(message, actor);
    }
  });
  // The write callback propagates stream failures to the entry point.
  const onStdoutError = () => {};
  process.stdout.on('error', onStdoutError);
  try {
    await serve(receive);
  } finally {
    process.stdout.off('error', onStdoutError);
  }
}

// This is a host API, not a public CLI authentication or listen flag. The
// embedding host owns lifetime and binds the returned factory only on loopback.
export async function launchHeadlessMcp(argv, hostOptions) {
  if (hostOptions === undefined) return runReadOnlyStdio(argv);
  if (argv.length !== 0) throw new Error('Authenticated MCP cannot be enabled with CLI options');
  const { createHeadlessMcp } = await import('./headless-launcher.mjs');
  return createHeadlessMcp(hostOptions);
}

function isDirectInvocation() {
  if (!process.argv[1]) return false;
  try {
    return realpathSync(fileURLToPath(import.meta.url)) === realpathSync(process.argv[1]);
  } catch {
    return false;
  }
}

if (isDirectInvocation()) {
  runReadOnlyStdio(process.argv.slice(2)).catch(() => {
    process.stderr.write('Read-only MCP stdio transport failed.\n');
    process.exitCode = 1;
  });
}
