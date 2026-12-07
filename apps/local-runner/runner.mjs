import { spawn } from 'node:child_process';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { expectedAnswer, fail, PROFILE, SCOPE, validId } from './protocol.mjs';

const MAX_STDOUT = 256 * 1024;
const TIMEOUT_MS = 180000;
const WINDOWS_ENV = new Set(['PATH', 'SYSTEMROOT', 'WINDIR', 'SYSTEMDRIVE', 'COMSPEC', 'PATHEXT',
  'USERPROFILE', 'LOCALAPPDATA', 'APPDATA', 'PROGRAMDATA', 'USERNAME', 'USERDOMAIN', 'HOMEDRIVE', 'HOMEPATH']);

export function codexInvocation(config, cwd, { profile, brief }, parentEnv = process.env) {
  if (profile !== PROFILE) fail(400, 'Invalid pilot profile');
  expectedAnswer(brief);
  const env = Object.fromEntries(Object.entries(parentEnv).filter(([name]) => WINDOWS_ENV.has(name.toUpperCase())));
  return {
    executable: config.executable,
    args: ['-a', 'never', 'exec', '-s', 'workspace-write', '--ephemeral', '--skip-git-repo-check',
      '-m', 'gpt-6.2-sol', '-c', 'windows.sandbox="mxc"', '--ignore-user-config', '--ignore-rules',
      '--disable', 'shell_tool', '-c', 'sandbox_workspace_write.network_access=false', '--json', '-'],
    options: {
      cwd, shell: false, windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'],
      env: { ...env, CODEX_HOME: config.codexHome, TEMP: cwd, TMP: cwd, RUST_LOG: 'error' },
    },
    input: `You are running an isolated arithmetic check. Do the arithmetic without tools. Reply with only the decimal integer, without formatting.\n${brief}\n`,
  };
}

export function parseOutput(output, brief) {
  let answer;
  try {
    for (const line of output.split(/\r?\n/u)) {
      if (!line) continue;
      const event = JSON.parse(line);
      if (event.type === 'item.completed' && event.item?.type === 'agent_message') answer = event.item.text;
    }
  } catch {
    return { status: 'invalid-output' };
  }
  if (typeof answer !== 'string' || answer.trim() !== String(expectedAnswer(brief))) return { status: 'invalid-output' };
  return { status: 'completed', answer: Number(answer) };
}

export async function launchCodex(config, task) {
  // The Hub has validated these identifiers. Validate again before using one as a directory name.
  if (!validId(task.attemptId)) fail(400, 'Invalid attempt ID');
  const cwd = join(config.workspaceRoot, task.attemptId);
  try {
    await mkdir(cwd);
  } catch {
    return { status: 'launch-failed' };
  }
  const invocation = codexInvocation(config, cwd, task);
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(invocation.executable, invocation.args, invocation.options);
    } catch {
      resolve({ status: 'launch-failed' });
      return;
    }
    let size = 0;
    let failure;
    const chunks = [];
    const timeout = setTimeout(() => {
      failure ??= 'timed-out';
      child.kill();
    }, TIMEOUT_MS);
    child.on('error', () => { failure ??= 'launch-failed'; });
    child.stdin.on('error', () => { failure ??= 'worker-failed'; });
    child.stdout.on('data', (chunk) => {
      if (failure) return;
      size += chunk.length;
      if (size > MAX_STDOUT) {
        failure = 'invalid-output';
        child.kill();
      } else {
        chunks.push(chunk);
      }
    });
    child.on('close', (code) => {
      clearTimeout(timeout);
      if (failure || code !== 0) resolve({ status: failure ?? 'worker-failed' });
      else resolve(parseOutput(Buffer.concat(chunks).toString('utf8'), task.brief));
    });
    child.stdin.end(invocation.input, 'utf8');
  });
}

export async function runOnce(request, outbox, launch) {
  let replayed = 0;
  for (const envelope of outbox.pending()) {
    await request('result', envelope);
    outbox.ack(envelope.attemptId);
    replayed++;
  }
  const task = await request('claim');
  if (task === null) return { state: 'idle', replayed };
  if (!validId(task.workId) || !validId(task.attemptId) || task.profile !== PROFILE
    || Object.keys(SCOPE).some((key) => task.scope?.[key] !== SCOPE[key])
    || task.receipt?.status !== 'claimed' || task.receipt.requestId !== task.attemptId) fail(400, 'Invalid Hub assignment');
  expectedAnswer(task.brief);
  const { workId, attemptId } = task;
  if (task.startedAt !== null) return { state: 'start-uncertain', workId };
  // An acknowledgement is a one-shot launch permit. Never retry this transition blindly.
  const start = await request('start', { workId, attemptId });
  if (!Number.isSafeInteger(start?.startedAt)) fail(409, 'Start acknowledgement missing');
  const result = await launch(task);
  outbox.save({ workId, attemptId, result });
  await request('result', { workId, attemptId, result });
  outbox.ack(attemptId);
  return { state: 'returned', workId, result };
}
