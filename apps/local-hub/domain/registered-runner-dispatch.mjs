import { loadData, localProjectId, transaction } from '../storage/store.mjs';
import { applyCommand, authorize, digest, fail, registeredRunnerResultAuthority } from './workflow.mjs';
import { prepareRegisteredRunnerHandoff, verifyRegisteredRunnerHandoff } from './registered-runner-handoff.mjs';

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
    // The JSON lock surrounds the latest source verification and the SQLite
    // start permit. No JSON business update is needed to issue this permit.
    return transaction(dataPath, async data => {
      const row = rows(data).find(entry => entry.packet.workId === workId);
      if (!row || row.state !== 'accepted' || row.attemptId !== attemptId) fail('registered-start-unconfirmed', 403);
      if (matchQueue(row.packet, queue.readRegisteredGit(workId)).attemptId !== attemptId) {
        fail('registered-runner-receipt-mismatch', 409);
      }
      const ctx = await context(data, row.packet.binding, undefined, priorFor(row));
      const peer = { runnerId: queue.status(identity).runner, fingerprint: identity.fingerprint,
        validFromMs: identity.validFrom, validToMs: identity.validTo };
      const verified = verifyRegisteredRunnerHandoff(row.packet, { ...ctx, peer });
      if (digest(verified) !== digest(row.packet)) fail('registered-start-packet-mismatch', 409);
      const { runnerId, fingerprint, repoId, expectedSha } = verified.binding;
      const started = queue.start(identity, workId, attemptId, correctionEnabled,
        { runnerId, fingerprint, repoId, expectedSha, expiresAtMs: verified.expiresAtMs });
      return { replay: true, receipt: started };
    }).then(result => result.receipt);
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
      const ctx = await context(data, binding, principal.id);
      const run = ctx.live.item?.runs?.at(-1);
      const ref = prior.packet.binding;
      if (prior.state !== 'accepted' || digest(binding) !== digest(ref) ||
          digest(ctx.ticket) !== prior.packet.ticketDigest || ctx.nowMs >= prior.packet.expiresAtMs ||
          run?.id !== ref.runId || run.fence !== ref.fence || !run.result || run.reconciledAt) {
        fail('registered-completed-receipt-no-longer-authorized', 403);
      }
      const queued = matchQueue(prior.packet, queue.readRegisteredGit(prior.packet.workId));
      if (prior.attemptId !== queued.attemptId || prior.resultReceipt.completedAt !== queued.completedAt ||
          !queued.result || prior.resultReceipt.resultDigest !== digest(queued.result)) {
        fail('registered-completed-receipt-mismatch', 409);
      }
      return { taskId, runId: ref.runId, fence: ref.fence, workId: prior.packet.workId,
        attemptId: prior.attemptId, state: prior.state };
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
      if (!row.resultReceipt) {
        const peer = { runnerId: queue.status(identity).runner, fingerprint: identity.fingerprint,
          validFromMs: identity.validFrom, validToMs: identity.validTo };
        verifyRegisteredRunnerHandoff(row.packet, { ...ctx, peer });
      }
      saved = queue.result(identity, workId, attemptId, value, correctionEnabled);
      const queued = matchQueue(row.packet, queue.readRegisteredGit(workId));
      if (queued.attemptId !== attemptId || queued.completedAt !== saved.completedAt || !queued.result) {
        fail('registered-runner-result-mismatch', 409);
      }
      const resultDigest = digest(queued.result);
      if (row.resultReceipt) {
        if (row.resultReceipt.resultDigest !== resultDigest || row.resultReceipt.completedAt !== queued.completedAt) {
          fail('registered-runner-result-mismatch', 409);
        }
        return { replay: true, receipt: row.resultReceipt };
      }
      const matched = queued.result.status === 'matched';
      const request = {
        taskId: b.taskId, operation: 'result', revision: data.revision, commandId: 'runner-result-' + workId,
        reason: 'Runner事前確認の結果を受領', runId: b.runId, fence: b.fence,
        outcome: matched ? 'success' : 'failed',
        summary: matched ? '登録Runnerで固定した版を確認済み' : '登録Runnerの事前確認は不一致または失敗',
        evidenceUrls: [], nextAction: '記録された確認結果をレビューする',
      };
      const command = applyCommand(data, request, ctx.live.principal, new Date(ctx.nowMs), registeredRunnerResultAuthority);
      if (command.replay) fail('registered-runner-result-already-bound', 409);
      row.resultReceipt = { command: command.receipt, completedAt: queued.completedAt, resultDigest };
      return { ...history(ctx.live.task, b.actorId, request.reason, ctx.nowMs, row.resultReceipt),
        executionBefore: command.before, executionAfter: command.after };
    });
    return saved;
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
      const enrollment = queue.status(identity);
      if (enrollment.state !== 'active' || queued.attemptId !== row.attemptId ||
          (!Number.isSafeInteger(queued.startedAt) || queued.startedAt <= 0) || queued.completedAt !== null ||
          enrollment.fingerprint !== b.fingerprint) fail('registered-observation-denied', 403);
      verifyRegisteredRunnerHandoff(packet, { ...ctx, peer: {
        runnerId: enrollment.runner, fingerprint: identity.fingerprint,
        validFromMs: identity.validFrom, validToMs: identity.validTo,
      } });
      // Read gate only: no Hub/queue receipt, start or lease update.
      return { replay: true, receipt: accept(Object.freeze({ workId: packet.workId,
        expiresAtMs: packet.expiresAtMs, runnerId: enrollment.runner })) };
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
  return { prepare: serial(prepare), confirm: serial(confirm), start: serial(start), submit: serial(submit), result: serial(result), withRunningObservation: serial(withRunningObservation) };
}
