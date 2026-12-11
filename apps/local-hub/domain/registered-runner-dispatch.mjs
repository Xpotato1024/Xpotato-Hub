import { loadData, localProjectId, transaction } from '../storage/store.mjs';
import { applyCommand, authorize, digest, executionState, fail, registeredRunnerResultAuthority } from './workflow.mjs';
import { prepareRegisteredRunnerHandoff, verifyRegisteredRunnerHandoff } from './registered-runner-handoff.mjs';
import { encodeGitResult } from '../../local-runner/git-contract.mjs';

const terminalResultText = Object.freeze({
  matched: '登録Runnerで固定した版を確認済み',
  mismatch: '登録Runnerが対象の版との不一致を確認',
  dirty: '登録Runnerが作業領域の未確定変更を確認',
  error: '登録Runnerが事前確認を実行できなかった',
});

function verifiedTerminalResult(queued, expectedSha) {
  if (!Number.isSafeInteger(queued.startedAt) || queued.startedAt <= 0 ||
      !Number.isSafeInteger(queued.completedAt) || queued.completedAt < queued.startedAt ||
      queued.result === null || queued.result === undefined) fail('registered-runner-terminal-result-missing', 409);
  try { return JSON.parse(encodeGitResult(queued.result, expectedSha)); }
  catch { fail('registered-runner-terminal-result-invalid', 409); }
}

// The owner-controlled host supplies the authority lookup and Runner store.
// This module does not construct an identity, grant, endpoint, or worker command.
export function createRegisteredRunnerDispatch({ dataPath, queue, readStandingTicket, clock = Date.now }) {
  if (typeof readStandingTicket !== 'function' || !queue ||
      !['dispatchRegisteredGit', 'readRegisteredGit', 'start', 'result', 'status'].every(key => typeof queue[key] === 'function')) {
    throw new TypeError('An independent standing-ticket lookup and registered Runner queue are required');
  }

  const rows = data => data.workflow?.registeredGitHandoffs ?? [];

  async function context(data, candidate, actorId, prior = null) {
    const task = data.tasks.find(t => t.id === candidate?.taskId);
    const item = task && data.workflow?.items.find(i => i.taskId === task.id);
    const projectId = task && localProjectId(task.project);
    const approved = projectId && await readStandingTicket({
      projectId, taskId: task.id, ticketId: candidate.ticketId,
    });
    // The transport supplies actorId, separately from the proposed packet. The
    // ticket lookup supplies the role/bounds; the proposer cannot approve itself.
    if (!approved?.principal || (actorId !== undefined && approved.principal.id !== actorId)) {
      fail('registered-standing-ticket-required', 403);
    }
    return { candidate, ticket: approved.ticket, nowMs: clock(), prior,
      live: { task, item, projectId, principal: approved.principal,
        planVersion: approved.planVersion, intentRef: approved.intentRef } };
  }

  function history(task, actorId, operation, nowMs, receipt) {
    return { at: new Date(nowMs).toISOString(), reason: operation, before: task, after: task, receipt,
      eventName: 'hub.execution.changed', operation, taskId: task.id, actorId };
  }

  function matchQueue(p, q) {
    const b = p.binding;
    if (!q || q.workId !== p.workId || q.runner !== b.runnerId ||
        q.repoId !== b.repoId || q.expectedSha !== b.expectedSha ||
        typeof q.attemptId !== 'string' || !q.attemptId) fail('registered-runner-queue-mismatch', 409);
    return q;
  }

  // No canonical ledger access on this boundary. Each strict verb still
  // repeats the current peer and standing-ticket check in its transaction.
  function requireFixedEnrollment(identity) {
    const enrolled = queue.status(identity);
    const nowMs = clock();
    if (enrolled?.state !== 'active' || enrolled.fingerprint !== identity.fingerprint ||
        !Number.isSafeInteger(identity.validFrom) || !Number.isSafeInteger(identity.validTo) ||
        !(identity.validFrom <= nowMs && nowMs < identity.validTo)) {
      fail('registered-runner-peer-no-longer-authorized', 403);
    }
    return enrolled;
  }

  function activePeer(identity, binding, nowMs) {
    const enrollment = requireFixedEnrollment(identity);
    if (enrollment.runner !== binding.runnerId || enrollment.fingerprint !== binding.fingerprint ||
        !Number.isSafeInteger(identity.validFrom) || !Number.isSafeInteger(identity.validTo) ||
        !(identity.validFrom <= nowMs && nowMs < identity.validTo)) {
      fail('registered-runner-peer-no-longer-authorized', 403);
    }
    return { runnerId: enrollment.runner, fingerprint: identity.fingerprint,
      validFromMs: identity.validFrom, validToMs: identity.validTo };
  }

  function priorFor(row, replacement) {
    if (!row) return null;
    const queued = queue.readRegisteredGit(row.packet.workId);
    if (!queued) {
      // The same canonical lock protects prepare and confirm. An unconfirmed
      // row with no durable queue record cannot have reached Runner start.
      // Infer terminal state only for an independently approved replacement
      // after both old deadlines and the canonical reconciliation.
      if (queued === null && replacement && row.state === 'pending' && row.attemptId === null && !row.resultReceipt) {
        const previous = row.packet.binding, { candidate, live, nowMs } = replacement;
        const current = live.item?.runs?.at(-1);
        const old = live.item?.runs?.find(run => run.id === previous.runId && run.fence === previous.fence);
        if (current?.id === candidate.runId && current.fence === candidate.fence &&
            current.id !== previous.runId && current.fence > previous.fence &&
            old && !old.result && Date.parse(old.reconciledAt) <= nowMs &&
            Date.parse(old.leaseUntil) <= nowMs && row.packet.expiresAtMs <= nowMs) {
          return { packet: row.packet, state: 'expired-unstarted' };
        }
      }
      return { packet: row.packet, state: row.state };
    }
    matchQueue(row.packet, queued);
    const state = queued.reconciliation ? 'reconciled'
      : queued.expiredAtMs !== null ? 'expired-unstarted' : row.state;
    return { packet: row.packet, state };
  }

  async function prepare(candidate, actorId) {
    if (typeof actorId !== 'string' || !actorId) fail('registered-orchestrator-required', 403);
    return transaction(dataPath, async data => {
      const prior = rows(data).findLast(row => row.packet.binding.taskId === candidate?.taskId);
      const ctx = await context(data, candidate, actorId);
      ctx.prior = priorFor(prior, ctx);
      const result = prepareRegisteredRunnerHandoff(ctx);
      if (result.kind === 'replay') return { replay: true, receipt: prior };
      const row = { packet: result.packet, state: 'pending', attemptId: null };
      (data.workflow.registeredGitHandoffs ??= []).push(row);
      return history(ctx.live.task, actorId, 'Runner配信準備', ctx.nowMs, row);
    });
  }

  async function confirm(workId, actorId) {
    if (typeof actorId !== 'string' || !actorId) fail('registered-orchestrator-required', 403);
    return transaction(dataPath, async data => {
      const row = rows(data).find(entry => entry.packet.workId === workId);
      if (!row) fail('registered-work-not-prepared', 404);
      const b = row.packet.binding;
      const ctx = await context(data, b, actorId, priorFor(row));
      const guard = prepareRegisteredRunnerHandoff(ctx);
      if (guard.kind !== 'replay') fail('registered-work-not-live', 409);
      if (row.state === 'accepted') {
        const queued = matchQueue(row.packet, queue.readRegisteredGit(workId));
        if (queued.attemptId !== row.attemptId) fail('registered-runner-receipt-mismatch', 409);
        return { replay: true, receipt: row };
      }

      // Durable pending precedes this operation. A crash before acknowledgement
      // leaves a replayable outbox record; ordinary Runner start remains blocked.
      const sent = queue.dispatchRegisteredGit(b.runnerId, b.fingerprint, workId, b.repoId, b.expectedSha);
      if (!sent || sent.workId !== workId || sent.runner !== b.runnerId) fail('registered-runner-receipt-mismatch', 409);
      const queued = matchQueue(row.packet, queue.readRegisteredGit(workId));
      row.state = 'accepted';
      row.attemptId = queued.attemptId;
      return history(ctx.live.task, actorId, 'Runner受付確認', ctx.nowMs, row);
    });
  }

  const needsRegisteredRoute = workId => /^handoff-[a-f0-9]{56}$/u.test(workId) &&
    queue.isLegacyNonGitWork?.(workId) !== true;
  function start(identity, workId, attemptId, correctionEnabled) {
    if (!needsRegisteredRoute(workId)) return queue.start(identity, workId, attemptId, correctionEnabled);
    return startRegistered(identity, workId, attemptId);
  }

  function startRegistered(identity, workId, attemptId) {
    // The JSON lock surrounds the latest source verification and the SQLite
    // start permit. No JSON business update is needed to issue this permit.
    return transaction(dataPath, async data => {
      const row = rows(data).find(entry => entry.packet.workId === workId);
      if (!row || row.state !== 'accepted' || row.attemptId !== attemptId) fail('registered-start-unconfirmed', 403);
      if (matchQueue(row.packet, queue.readRegisteredGit(workId)).attemptId !== attemptId) {
        fail('registered-runner-receipt-mismatch', 409);
      }
      const ctx = await context(data, row.packet.binding, undefined, priorFor(row));
      const peer = activePeer(identity, row.packet.binding, ctx.nowMs);
      const verified = verifyRegisteredRunnerHandoff(row.packet, { ...ctx, peer });
      if (digest(verified) !== digest(row.packet)) fail('registered-start-packet-mismatch', 409);
      const { runnerId, fingerprint, repoId, expectedSha } = verified.binding;
      const started = queue.start(identity, workId, attemptId, false,
        { runnerId, fingerprint, repoId, expectedSha, expiresAtMs: verified.expiresAtMs });
      return { replay: true, receipt: started };
    }).then(result => result.receipt);
  }

  function readQueue(workId) { return queue.readRegisteredGit(workId); }

  function readStatusQueue(workId) {
    try { return readQueue(workId); }
    catch { fail('registered-runner-journal-unavailable', 409); }
  }

  function verifyCompletedReceipt(row, ctx, read = readQueue) {
    const b = row.packet.binding;
    const { item, task, principal, projectId, planVersion, intentRef } = ctx.live;
    const run = item?.runs?.at(-1);
    const command = row.resultReceipt?.command;
    if (row.state !== 'accepted' || digest(ctx.candidate) !== digest(b) ||
        digest(ctx.ticket) !== row.packet.ticketDigest || ctx.nowMs >= row.packet.expiresAtMs ||
        principal?.kind !== 'agent' || principal.role !== 'orchestrator' || principal.id !== b.actorId ||
        task?.id !== b.taskId || projectId !== b.projectId ||
        planVersion !== b.planVersion || intentRef !== b.intentRef ||
        item?.executionApproved !== true || !item.authorizedKinds?.includes('agent') ||
        item.environment !== b.environment || item.scope !== b.scope || item.approvalRef !== b.approvalRef ||
        run?.id !== b.runId || run.fence !== b.fence || run.actor?.id !== b.actorId || run.actor?.kind !== 'agent' ||
        !run.result || run.reconciledAt || command?.operation !== 'result' || command.taskId !== b.taskId ||
        command.runId !== b.runId || command.fence !== b.fence || command.actorId !== b.actorId ||
        command.commandId !== 'runner-result-' + row.packet.workId || command.at !== run.result.at) {
      fail('registered-completed-receipt-no-longer-authorized', 403);
    }
    authorize(principal, b.taskId);
    const queued = matchQueue(row.packet, read(row.packet.workId));
    const terminal = verifiedTerminalResult(queued, b.expectedSha);
    if (row.attemptId !== queued.attemptId || row.resultReceipt.completedAt !== queued.completedAt ||
        row.resultReceipt.resultDigest !== digest(terminal) ||
        (Object.hasOwn(row.resultReceipt,'resultKind') && row.resultReceipt.resultKind !== terminal.status) ||
        run.result.outcome !== (terminal.status === 'matched' ? 'success' : 'failed')) {
      fail('registered-completed-receipt-mismatch', 409);
    }
    return queued;
  }

  async function submit({ taskId, ticketId }, principal) {
    authorize(principal, taskId);
    if (typeof taskId !== 'string' || !/^[a-z0-9][a-z0-9-]{1,79}$/u.test(taskId) ||
        typeof ticketId !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,199}$/u.test(ticketId)) {
      fail('registered-submit-invalid', 400);
    }
    if (principal.kind !== 'agent' || principal.role !== 'orchestrator') {
      fail('registered-orchestrator-required', 403);
    }
    const data = await loadData(dataPath);
    const task = data.tasks.find(entry => entry.id === taskId);
    if (!task) fail('registered-task-not-found', 404);
    const projectId = localProjectId(task.project);
    const approved = await readStandingTicket({ projectId, taskId, ticketId });
    const binding = approved?.ticket?.binding;
    if (!binding || binding.projectId !== projectId || binding.taskId !== taskId || binding.ticketId !== ticketId) {
      fail('registered-standing-ticket-required', 403);
    }
    // Post-result replay is receipt retrieval, never another dispatch. Keep
    // the same live ticket bounds and do not expose an earlier fence.
    const prior = rows(data).findLast(row => row.packet.binding.taskId === taskId);
    if (prior?.resultReceipt && prior.packet.binding.ticketId === ticketId) {
      const replay = await transaction(dataPath, async current => {
        const confirmed = rows(current).findLast(row => row.packet.binding.taskId === taskId);
        if (confirmed?.packet.workId !== prior.packet.workId || !confirmed.resultReceipt) {
          fail('registered-completed-receipt-no-longer-authorized', 403);
        }
        const ctx = await context(current, binding, principal.id);
        const ref = confirmed.packet.binding;
        verifyCompletedReceipt(confirmed, ctx);
        return { replay: true, receipt: { taskId, runId: ref.runId, fence: ref.fence,
          workId: confirmed.packet.workId, attemptId: confirmed.attemptId, state: confirmed.state } };
      });
      return replay.receipt;
    }
    // Prepare and confirm both re-resolve scope and the live lease under the
    // ledger write lock. Only these two opaque IDs are supplied by the caller.
    const planned = await prepare(binding, principal.id);
    const { receipt } = await confirm(planned.receipt.packet.workId, principal.id);
    return { taskId, runId: binding.runId, fence: binding.fence, workId: receipt.packet.workId,
      attemptId: receipt.attemptId, state: receipt.state };
  }

  async function result(identity, workId, attemptId, value, correctionEnabled) {
    if (!needsRegisteredRoute(workId)) return queue.result(identity, workId, attemptId, value, correctionEnabled);
    return resultRegistered(identity, workId, attemptId, value);
  }

  async function resultRegistered(identity, workId, attemptId, value) {
    let saved;
    await transaction(dataPath, async data => {
      const row = rows(data).find(entry => entry.packet.workId === workId);
      if (!row || row.state !== 'accepted' || row.attemptId !== attemptId) fail('registered-result-unconfirmed', 403);
      const b = row.packet.binding;
      // Never complete the Runner journal after a known revocation, expiry
      // or fence change. Exact replay of a committed receipt cannot advance Hub.
      const ctx = await context(data, b, undefined, priorFor(row));
      if (digest(ctx.ticket) !== row.packet.ticketDigest || ctx.nowMs >= row.packet.expiresAtMs) {
        fail('registered-result-ticket-no-longer-authorized', 403);
      }
      const peer = activePeer(identity, b, ctx.nowMs);
      const permit = { runnerId: b.runnerId, fingerprint: b.fingerprint, repoId: b.repoId,
        expectedSha: b.expectedSha, expiresAtMs: row.packet.expiresAtMs };
      if (row.resultReceipt) {
        // Re-pin the canonical run and already-committed journal before delegating
        // even an idempotent retry to the authenticated result adapter.
        const queued = verifyCompletedReceipt(row, ctx);
        saved = queue.result(identity, workId, attemptId, value, false, permit);
        if (queued.completedAt !== saved.completedAt || saved.attemptId !== attemptId || saved.workId !== workId) {
          fail('registered-runner-result-mismatch', 409);
        }
        return { replay: true, receipt: row.resultReceipt };
      }
      verifyRegisteredRunnerHandoff(row.packet, { ...ctx, peer });
      const attempted = digest(JSON.parse(encodeGitResult(value, b.expectedSha)));
      saved = queue.result(identity, workId, attemptId, value, false, permit);
      const queued = matchQueue(row.packet, queue.readRegisteredGit(workId));
      const terminal = verifiedTerminalResult(queued, b.expectedSha);
      const resultDigest = digest(terminal);
      if (queued.attemptId !== attemptId || queued.completedAt !== saved?.completedAt ||
          saved?.attemptId !== attemptId || saved?.workId !== workId || resultDigest !== attempted) {
        fail('registered-runner-result-mismatch', 409);
      }
      const matched = terminal.status === 'matched';
      const request = {
        taskId: b.taskId, operation: 'result', revision: data.revision, commandId: 'runner-result-' + workId,
        reason: 'Runner事前確認の結果を受領', runId: b.runId, fence: b.fence,
        outcome: matched ? 'success' : 'failed',
        summary: terminalResultText[terminal.status],
        evidenceUrls: [], nextAction: '記録された確認結果をレビューする',
      };
      const command = applyCommand(data, request, ctx.live.principal, new Date(ctx.nowMs), registeredRunnerResultAuthority);
      if (command.replay) fail('registered-runner-result-already-bound', 409);
      row.resultReceipt = { command: command.receipt, completedAt: queued.completedAt, resultDigest, resultKind: terminal.status };
      return { ...history(ctx.live.task, b.actorId, request.reason, ctx.nowMs, row.resultReceipt),
        executionBefore: command.before, executionAfter: command.after };
    });
    return saved;
  }

  async function readStatus({taskId}, principal) {
    authorize(principal, taskId);
    if (principal.kind !== 'agent' || principal.role !== 'orchestrator') {
      fail('registered-orchestrator-required', 403);
    }
    const result = await transaction(dataPath, async data => {
      const task = data.tasks.find(row => row.id === taskId);
      if (!task || localProjectId(task.project) !== principal.projectId) fail('registered-task-not-in-project', 403);
      const item = data.workflow?.items.find(row => row.taskId === taskId);
      const run = item?.runs.at(-1);
      const project = (state, reason) => ({ replay:true,
        receipt:{ taskId, kind:'fixed-git-preflight', state, ...(reason ? {reason} : {}) } });
      if (!run || run.reconciledAt || run.actor?.id !== principal.id) return project('unrecorded','no-current-run');
      const row = rows(data).findLast(entry => entry.packet.binding.taskId === taskId &&
        entry.packet.binding.runId === run.id && entry.packet.binding.fence === run.fence &&
        entry.packet.binding.actorId === principal.id);
      if (!row) return project('unrecorded','no-confirmed-dispatch');
      if (executionState(item, clock()) === 'recovery') return project('blocked','reconciliation-required');
      try {
        const ctx = await context(data, row.packet.binding, principal.id);
        if (row.resultReceipt) {
          verifyCompletedReceipt(row, ctx, readStatusQueue);
          return project('result-recorded');
        }
        // Read the Runner journal after the async authority lookup so cancellation
        // during that lookup supersedes a pending or started observation.
        const queued = readStatusQueue(row.packet.workId);
        if (queued) {
          matchQueue(row.packet, queued);
          if (queued.reconciliation || queued.expiredAtMs !== null) return project('blocked','records-unconfirmed');
        }
        const check = prepareRegisteredRunnerHandoff({ ...ctx, prior: { packet:row.packet, state:row.state } });
        if (check.kind !== 'replay' || digest(check.packet) !== digest(row.packet)) {
          return project('blocked','authorization-unconfirmed');
        }
        if (row.state === 'pending') return project('pending','acceptance-unconfirmed');
        if (!queued || queued.attemptId !== row.attemptId) return project('blocked','records-unconfirmed');
        if (queued.completedAt !== null) return queued.result ?
          project('result-pending','canonical-confirmation-pending') : project('blocked','records-unconfirmed');
        if (queued.startedAt !== null) return Number.isSafeInteger(queued.startedAt) && queued.startedAt > 0 ?
          project('start-recorded') : project('blocked','records-unconfirmed');
        return project('accepted');
      } catch (error) {
        if (error?.status === 403) return project('blocked','authorization-unconfirmed');
        if (error?.status === 409) return project('blocked','records-unconfirmed');
        throw error;
      }
    });
    return result.receipt;
  }

  async function claimRegistered(identity) {
    const denied = () => fail('registered-claim-not-authorized', 403);
    if (typeof queue.claimRegisteredGit !== 'function') denied();
    const result = await transaction(dataPath, async data => {
      const peer = queue.status(identity);
      if (peer.state !== 'active' || peer.fingerprint !== identity.fingerprint) denied();
      const row = rows(data).findLast(entry => entry.state === 'accepted' && !entry.resultReceipt &&
        entry.packet.binding.runnerId === peer.runner && entry.packet.binding.fingerprint === peer.fingerprint);
      if (!row) return { replay: true, receipt: null };
      const ctx = await context(data, row.packet.binding, undefined, priorFor(row));
      const verified = verifyRegisteredRunnerHandoff(row.packet, {
        ...ctx, peer: activePeer(identity, row.packet.binding, ctx.nowMs),
      });
      const q = matchQueue(verified, queue.readRegisteredGit(verified.workId));
      if (q.attemptId !== row.attemptId || q.completedAt !== null) denied();
      const { runnerId, fingerprint, repoId, expectedSha } = verified.binding;
      const claimed = queue.claimRegisteredGit(identity, verified.workId, row.attemptId,
        { runnerId, fingerprint, repoId, expectedSha, expiresAtMs: verified.expiresAtMs });
      return { replay: true, receipt: claimed };
    });
    return result.receipt;
  }

  async function withRunningObservation(identity, binding, accept) {
    if (typeof accept !== 'function') fail('registered-observation-denied', 403);
    const reply = await transaction(dataPath, async data => {
      const row = rows(data).findLast(entry => entry.packet.binding.taskId === binding.taskId);
      const packet = row?.packet;
      const b = packet?.binding;
      if (row?.state !== 'accepted' || row.attemptId !== binding.attemptId || row.resultReceipt ||
          b?.runId !== binding.runId || b.fence !== binding.fence) fail('registered-observation-denied', 403);
      const ctx = await context(data, b, undefined, priorFor(row));
      const queued = matchQueue(packet, queue.readRegisteredGit(packet.workId));
      const peer = activePeer(identity, b, ctx.nowMs);
      if (queued.attemptId !== row.attemptId || queued.reconciliation !== null || queued.expiredAtMs !== null ||
          !Number.isSafeInteger(queued.startedAt) || queued.startedAt <= 0 || queued.completedAt !== null) {
        fail('registered-observation-denied', 403);
      }
      verifyRegisteredRunnerHandoff(packet, { ...ctx, peer });
      // Read gate only: no Hub/queue receipt, start or lease update.
      return { replay: true, receipt: accept(Object.freeze({ workId: packet.workId,
        expiresAtMs: packet.expiresAtMs, runnerId: peer.runnerId })) };
    });
    return reply.receipt;
  }

  // Serialize same-controller wire calls before reaching the cross-process
  // JSON lock. Every caller still gets a fresh authority check under that lock.
  let tail = Promise.resolve();
  let outstanding = 0;
  function serial(fn) {
    return (...args) => {
      if (outstanding >= 64) fail('registered-dispatch-busy', 409);
      outstanding++;
      const run = tail.then(() => fn(...args));
      tail = run.catch(() => undefined).finally(() => { outstanding--; });
      return run;
    };
  }
  return { prepare: serial(prepare), confirm: serial(confirm), start: serial(start),
    submit: serial(submit), result: serial(result), readStatus: serial(readStatus),
    requireFixedEnrollment, claimRegistered: serial(claimRegistered), startRegistered: serial(startRegistered),
    resultRegistered: serial(resultRegistered), withRunningObservation: serial(withRunningObservation) };
}
