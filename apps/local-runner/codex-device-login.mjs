import { appServer } from './codex-app-server.mjs';

export const deviceUrl = 'https://auth.openai.com/codex/device';

function accountState(result) {
  if (result?.requiresOpenaiAuth !== true) return 'unavailable';
  if (result.account === null) return 'auth-required';
  return result.account?.type === 'chatgpt' ? 'auth-recognized' : 'unavailable';
}

export function deviceLogin(spawnChild, {
  challengeMs = 10 * 60_000, rpcMs = 12_000, diagnosticSink, canStart, completionState = 'auth-recognized',
} = {}) {
  let state = 'unchecked';
  let current;
  let diagnosticsLeft = 256;

  function diagnose(phase, reason) {
    if (typeof diagnosticSink !== 'function' || diagnosticsLeft === 0) return;
    diagnosticsLeft--;
    const event = { phase, reason, atMs: Date.now() };
    // The sink cannot interrupt state transitions or child cleanup.
    void Promise.resolve().then(() => diagnosticSink(event)).catch(() => {});
  }

  function snapshot() {
    if (state === 'waiting' && Date.now() >= current.expiresAt) void expire(current);
    return state === 'waiting'
      ? { state, code: current.code, expiresAt: current.expiresAt }
      : { state, busy: Boolean(current) };
  }

  function finish(operation, nextState, reason, cancel = false) {
    if (operation !== current || operation.finishing) return operation.finishing;
    state = nextState;
    delete operation.code;
    operation.earlyCompletions.length = 0;
    clearTimeout(operation.timer);
    operation.finishing = (async () => {
      try {
        if (cancel && operation.loginId) await operation.rpc.cancel(operation.loginId);
      } catch {
        // Closing the dedicated child ends local polling if cancellation failed.
      } finally {
        await operation.rpc?.stop();
        current = undefined;
      }
    })();
    diagnose(operation.phase, reason);
    return operation.finishing;
  }

  function expire(operation) {
    return finish(operation, 'expired', operation.expiryReason, true);
  }

  async function completed(operation, notice) {
    if (operation !== current || operation.finishing || typeof notice?.success !== 'boolean' ||
        typeof notice.loginId !== 'string' || notice.loginId.length > 128) return;
    if (state === 'starting' && !operation.loginId) {
      if (operation.earlyCompletions.length < 8) {
        operation.earlyCompletions.push({ loginId: notice.loginId, success: notice.success });
      }
      return;
    }
    if (state !== 'waiting' || notice.loginId !== operation.loginId) return;
    if (Date.now() >= operation.expiresAt) {
      await expire(operation);
      return;
    }
    if (!notice.success) {
      await finish(operation, 'failed', 'provider-negative-completion');
      return;
    }
    delete operation.code;
    state = 'confirming';
    operation.phase = 'confirming';
    diagnose(operation.phase, 'provider-reported-success');
    try {
      const confirmed = accountState(await operation.rpc.read());
      if (Date.now() >= operation.expiresAt) await expire(operation);
      else await finish(operation, confirmed === 'auth-recognized' ? completionState : confirmed,
        confirmed === 'auth-recognized' ? 'auth-recognized' : 'local-auth-not-visible');
    } catch {
      await finish(operation, 'unavailable', 'rpc-failed');
    }
  }

  async function run(action, sessionDeadline) {
    if (current) return snapshot();
    const operation = { earlyCompletions: [], phase: 'launching' };
    current = operation;
    state = 'checking';
    try {
      operation.rpc = appServer(spawnChild(), notice => { void completed(operation, notice); },
        () => { void finish(operation, 'unavailable', 'transport-failed'); }, rpcMs);
      operation.phase = 'initializing';
      await operation.rpc.initialize();
      operation.phase = 'checking-account';
      const before = accountState(await operation.rpc.read());
      if (operation.finishing) return snapshot();
      const eligible = action === 'start' && before === 'auth-required' ||
        action === 'reauth' && before === 'auth-recognized';
      if (!eligible) {
        await finish(operation, before, action === 'check' ? 'check-finished' : 'action-ineligible');
        return snapshot();
      }
      if (canStart && !await canStart()) {
        await finish(operation, 'unavailable', 'start-unavailable');
        return snapshot();
      }
      if (operation.finishing) return snapshot();
      if (Date.now() >= sessionDeadline) {
        await finish(operation, before, 'owner-session-expired');
        return snapshot();
      }

      state = 'starting';
      operation.phase = 'starting';
      const challengeDeadline = Date.now() + challengeMs;
      const expiresAt = Math.min(challengeDeadline, sessionDeadline);
      operation.expiryReason = sessionDeadline <= challengeDeadline ? 'owner-session-expired' : 'challenge-expired';
      const result = await operation.rpc.start();
      if (operation.finishing) return snapshot();
      if (typeof result?.loginId === 'string' && /^[\w-]{1,128}$/.test(result.loginId)) {
        operation.loginId = result.loginId;
      }
      if (result?.type !== 'chatgptDeviceCode' || result.verificationUrl !== deviceUrl ||
          typeof result.userCode !== 'string' || !/^[A-Z0-9-]{4,32}$/i.test(result.userCode) ||
          !operation.loginId) {
        await finish(operation, 'unavailable', 'invalid-challenge', true);
      } else if (Date.now() >= expiresAt) {
        await expire(operation);
      } else {
        operation.code = result.userCode;
        operation.expiresAt = expiresAt;
        state = 'waiting';
        operation.phase = 'waiting';
        operation.timer = setTimeout(() => { void expire(operation); }, expiresAt - Date.now());
        diagnose(operation.phase, 'challenge-ready');
        const early = operation.earlyCompletions.find(notice => notice.loginId === operation.loginId);
        operation.earlyCompletions.length = 0;
        if (early) await completed(operation, early);
      }
    } catch {
      await finish(operation, 'unavailable', operation.phase === 'launching' ? 'transport-failed' : 'rpc-failed', true);
    }
    return snapshot();
  }

  async function cancel(reason) {
    // A confirmation read may be in flight. The matching completion already ended login polling.
    if (current) await finish(current, 'cancelled', reason, state === 'waiting');
    return snapshot();
  }

  return {
    snapshot, run,
    cancel: () => cancel('cancelled'),
    expireSession: () => cancel('owner-session-expired'),
  };
}
