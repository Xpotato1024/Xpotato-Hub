import { spawn } from 'node:child_process';
import { expectedAnswer, fail, fields, PROFILE, RECONCILIATION_DISPOSITIONS, SCOPE, validId } from './protocol.mjs';
import { encodeReviewResult, REVIEW_PROFILE, REVIEW_SCOPE, validateSnapshot } from './document-review.mjs';
import { CORRECTION_PROFILE, correctionIsFresh, correctionRelease, encodeCorrectionResult, encodeGitResult,
  GIT_PROFILE, gitInput, gitScope } from './git-contract.mjs';
import { InsufficientWorkspaceCapacity } from './workspace-allocation.mjs';
import { collectHostMemory, hostMemoryTask } from './host-memory-task.mjs';
import { authenticatedHome } from './workspace-paths.mjs';
import { registeredCorrectionIsEligible } from './registered-correction.mjs';
import { createRegisteredCorrectionMxc } from './registered-correction-mxc.mjs';

const MAX_STDOUT = 256 * 1024;
const TIMEOUT_MS = 180000;
const WINDOWS_ENV = new Set(['PATH', 'SYSTEMROOT', 'WINDIR', 'SYSTEMDRIVE', 'COMSPEC', 'PATHEXT',
  'USERPROFILE', 'LOCALAPPDATA', 'APPDATA', 'PROGRAMDATA', 'USERNAME', 'USERDOMAIN', 'HOMEDRIVE', 'HOMEPATH']);
const HOME_ENV = process.platform === 'win32' ? 'USERPROFILE' : 'HOME';

export function codexEnvironment(codexHome, cwd, parentEnv) {
  const env = Object.fromEntries(Object.entries(parentEnv).filter(([name]) =>
    (WINDOWS_ENV.has(name.toUpperCase()) || (process.platform !== 'win32' && name === 'HOME'))
    && (codexHome !== undefined || !['HOME', 'USERPROFILE', 'HOMEDRIVE', 'HOMEPATH'].includes(name.toUpperCase()))));
  if (codexHome === undefined) env[HOME_ENV] = authenticatedHome();
  else env.CODEX_HOME = codexHome;
  return { ...env, TEMP: cwd, TMP: cwd, RUST_LOG: 'error' };
}

export function codexInvocation(config, cwd, { profile, brief }, parentEnv = process.env) {
  if (profile !== PROFILE) fail(400, 'Invalid pilot profile');
  expectedAnswer(brief);
  return {
    executable: config.executable,
    args: ['-a', 'never', 'exec', '-s', 'workspace-write', '--ephemeral', '--skip-git-repo-check',
      '-m', 'gpt-6.2-sol', '-c', 'windows.sandbox="mxc"', '--ignore-user-config', '--ignore-rules',
      '--disable', 'shell_tool', '-c', 'sandbox_workspace_write.network_access=false', '--json', '-'],
    options: {
      cwd, shell: false, windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'],
      env: codexEnvironment(config.codexHome, cwd, parentEnv),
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

export async function launchCodex(config, task, signal, allocation) {
  if (signal?.aborted) return { status: 'worker-failed' };
  let invocation;
  try {
    const cwd = allocation.createAttempt(task.attemptId);
    invocation = codexInvocation(config, cwd, task);
    if (config.codexHome === undefined && invocation.options.env[HOME_ENV] !== allocation.defaultHome) {
      return { status: 'launch-failed' };
    }
  } catch {
    return { status: 'launch-failed' };
  }
  return new Promise((resolve) => {
    if (signal?.aborted) {
      resolve({ status: 'worker-failed' });
      return;
    }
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
    const stop = () => {
      failure ??= 'worker-failed';
      child.kill();
    };
    signal?.addEventListener('abort', stop, { once: true });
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
      signal?.removeEventListener('abort', stop);
      if (failure || code !== 0) resolve({ status: failure ?? 'worker-failed' });
      else resolve(parseOutput(Buffer.concat(chunks).toString('utf8'), task.brief));
    });
    child.stdin.end(invocation.input, 'utf8');
  });
}

async function postResult(request, outbox, envelope, onResultReceipt) {
  let receipt;
  try {
    receipt = await request('result', envelope);
  } catch (error) {
    const terminal = error.receipt;
    if (error.status !== 409 || terminal?.status !== 'reconciled'
      || terminal.workId !== envelope.workId || terminal.attemptId !== envelope.attemptId
      || !RECONCILIATION_DISPOSITIONS.includes(terminal.disposition)
      || !Number.isSafeInteger(terminal.reconciledAt)) throw error;
    outbox.ack(envelope.attemptId);
    return terminal.disposition;
  }
  if (receipt?.workId !== envelope.workId || receipt?.attemptId !== envelope.attemptId
    || !Number.isSafeInteger(receipt?.completedAt)) fail(502, 'Result acknowledgement unavailable');
  outbox.ack(envelope.attemptId);
  onResultReceipt?.({ workId: receipt.workId, attemptId: receipt.attemptId, completedAt: receipt.completedAt });
}

export async function runOnce(request, outbox, launch, options = {}) {
  let { correction } = options;
  const { reviewEnabled = false, launchGit, signal, beforeCodexStart, clock = Date.now,
    hostMemoryEnabled = false, openGitObservation, onResultReceipt } = options;
  if (Object.hasOwn(options, 'heldCorrection')) {
    if (Object.hasOwn(options, 'correction')) throw new TypeError('Conflicting correction options');
    correction = createRegisteredCorrectionMxc(options.heldCorrection, { clock });
    if (!correction) throw new TypeError('Invalid held correction');
  }
  const approved = correction && correctionRelease(correction.release);
  const boundApproval = correction?.approval;
  const registeredEligible = async () => {
    if (correction?.route !== 'registered' || !boundApproval || !Object.isFrozen(boundApproval) ||
        typeof correction.observe !== 'function') return false;
    try {
      const observation = await correction.observe(signal);
      return registeredCorrectionIsEligible(boundApproval, approved, observation, clock());
    } catch {
      return false;
    }
  };
  const hostMemory = hostMemoryEnabled === true && !correction && !reviewEnabled && !launchGit;
  const stopped = { state: 'stopped' };
  let replayed = 0;
  for (const envelope of outbox.pending()) {
    if (signal?.aborted) return stopped;
    await postResult(request, outbox, envelope, onResultReceipt);
    replayed++;
  }
  if (signal?.aborted) return stopped;
  const task = await request('claim', approved ? { correctionProfile: CORRECTION_PROFILE }
    : reviewEnabled ? { reviewProfile: REVIEW_PROFILE }
    : launchGit ? { gitProfile: GIT_PROFILE }
    : hostMemory ? { hostMemoryProfile: hostMemoryTask.wireProfile } : undefined);
  if (signal?.aborted) return stopped;
  if (task === null) return { state: 'idle', replayed };
  const release = approved ? correctionRelease(task?.release) : null;
  const review = reviewEnabled && task?.profile === REVIEW_PROFILE;
  const git = launchGit && !reviewEnabled && task?.profile === GIT_PROFILE;
  const scope = release ? gitScope(approved.repoId) : git ? gitScope(task.scope?.repoId) : review ? REVIEW_SCOPE : SCOPE;
  fields(task, ['workId', 'attemptId', 'profile', 'scope', 'receipt', 'startedAt',
    release ? 'release' : git ? 'expectedSha' : review ? 'snapshot' : 'brief']);
  fields(task.scope, Object.keys(scope));
  if (!validId(task.workId) || !validId(task.attemptId) ||
    task.profile !== (release ? CORRECTION_PROFILE : git ? GIT_PROFILE : review ? REVIEW_PROFILE
      : hostMemory ? hostMemoryTask.wireProfile : PROFILE)
    || Object.keys(scope).some((key) => task.scope[key] !== scope[key])
    || task.receipt?.status !== 'claimed' || task.receipt.requestId !== task.attemptId
    || task.receipt.expectedRevision !== 0 || task.receipt.revision !== 1
    || (task.startedAt !== null && !Number.isSafeInteger(task.startedAt))) fail(400, 'Invalid Hub assignment');
  if (release) {
    fields(task.receipt, ['status', 'requestId', 'expectedRevision', 'revision']);
    if (task.workId !== correction.workId || JSON.stringify(release) !== JSON.stringify(approved)) {
      fail(403, 'Correction assignment does not match local approval');
    }
  } else if (git) {
    fields(task.receipt, ['status', 'requestId', 'expectedRevision', 'revision']);
    gitInput(task.scope.repoId, task.expectedSha);
  }
  else if (review) validateSnapshot(task.snapshot);
  else if (hostMemory) {
    fields(task.receipt, ['status', 'requestId', 'expectedRevision', 'revision']);
    if (task.brief !== hostMemoryTask.wireProfile) fail(400, 'メモリ採取の割り当てが不正です');
  }
  else expectedAnswer(task.brief);
  const { workId, attemptId } = task;
  const uncertain = { state: 'start-uncertain', workId };
  if (task.startedAt !== null) return uncertain;
  let prepared;
  if (release) {
    if (outbox.hasStart(attemptId)) return uncertain;
    if (!correctionIsFresh(release, clock()) || !await registeredEligible()) {
      return { state: 'correction-preflight-rejected', workId };
    }
    prepared = await correction.prepare(approved, signal);
    if (signal?.aborted) return stopped;
    if (!prepared || !correctionIsFresh(release, clock()) || !await registeredEligible() || signal?.aborted) {
      return { state: 'correction-preflight-rejected', workId };
    }
  } else if (!git && !review && !hostMemory && beforeCodexStart) {
    if (outbox.hasStart(attemptId)) return uncertain;
    try {
      beforeCodexStart(attemptId);
    } catch (error) {
      if (!(error instanceof InsufficientWorkspaceCapacity)) throw error;
      return { state: 'waiting-for-workspace-capacity', workId };
    }
  }
  if (!outbox.reserveStart(attemptId)) return uncertain;
  let acknowledgedStart;
  // An acknowledgement is a one-shot launch permit. Never retry this transition blindly.
  try {
    const start = await request('start', { workId, attemptId });
    fields(start, ['startedAt']);
    if (!Number.isSafeInteger(start.startedAt) || (git && start.startedAt <= 0)) fail(409, 'Start acknowledgement missing');
    acknowledgedStart = start.startedAt;
    if (release && !correctionIsFresh(release, start.startedAt)) fail(409, 'Correction start was outside the release window');
  } catch (error) {
    const terminal = error.receipt;
    if (error.status === 409 && terminal?.status === 'expired-unstarted' && terminal.workId === workId
      && terminal.attemptId === attemptId && Number.isSafeInteger(terminal.expiredAtMs)) {
      outbox.ack(attemptId);
      return { state: 'expired-unstarted', workId };
    }
    // Keep the local intent even if the request was lost before reaching the Hub.
    throw Object.assign(new Error(error.message, { cause: error }), { startUncertain: workId });
  }
  let result;
  if (release) {
    result = { status: 'verification-failed' };
    if (!signal?.aborted && correctionIsFresh(release, clock()) && await registeredEligible() && !signal?.aborted) {
      try {
        result = JSON.parse(encodeCorrectionResult(await correction.complete(approved, prepared, signal), approved));
      } catch {
        // The checkout belongs to the local operator. Preserve it for reconciliation.
      }
    }
  } else if (git) {
    let observation;
    try {
      if (!signal?.aborted && typeof openGitObservation === 'function') {
        try { observation = await openGitObservation({
          acknowledged: Object.freeze({ workId, attemptId, startedAt: acknowledgedStart }),
          assignment: Object.freeze({ profile: GIT_PROFILE, repoId: task.scope.repoId, expectedSha: task.expectedSha }),
        }, signal); }
        catch { /* An unavailable observer cannot change existing Git authority. */ }
      }
      result = signal?.aborted ? { status: 'error', code: 'aborted' } : await launchGit(task, signal, observation?.child);
      result = JSON.parse(encodeGitResult(result, task.expectedSha));
    } catch {
      result = { status: 'error', code: 'invalid-output' };
    } finally {
      try { await observation?.close(); } catch { /* Observation does not change existing work. */ }
    }
  } else if (hostMemory) {
    result = { status: 'worker-failed' };
    if (!signal?.aborted) {
      try {
        result = collectHostMemory();
      } catch {
        // The result carries only the fixed failure status.
      }
    }
  } else {
    result = signal?.aborted ? { status: 'worker-failed' } : await launch(task);
  }
  if (review) {
    try {
      result = JSON.parse(encodeReviewResult(result, task.snapshot));
    } catch {
      result = { status: 'invalid-output' };
    }
  }
  const envelope = { workId, attemptId, result };
  outbox.save(envelope);
  const disposition = await postResult(request, outbox, envelope, onResultReceipt);
  if (disposition) return { state: 'reconciled', workId, disposition };
  return { state: 'returned', workId, result };
}
