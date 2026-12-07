import { appServer } from './app-server.mjs';

export const deviceUrl = 'https://auth.openai.com/codex/device';

function accountState(result) {
  if (result?.requiresOpenaiAuth !== true) return 'unavailable';
  if (result.account === null) return 'auth-required';
  return result.account?.type === 'chatgpt' ? 'auth-recognized' : 'unavailable';
}

export function deviceLogin(spawnChild, { challengeMs = 10 * 60_000, rpcMs = 12_000 } = {}) {
  let state = 'unchecked';
  let current;

  function snapshot() {
    if (state === 'waiting' && Date.now() >= current.expiresAt) void finish(current, 'expired', true);
    return state === 'waiting'
      ? { state, code: current.code, expiresAt: current.expiresAt }
      : { state, busy: Boolean(current) };
  }

  function finish(operation, nextState, cancel = false) {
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
    return operation.finishing;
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
      await finish(operation, 'expired', true);
      return;
    }
    if (!notice.success) {
      await finish(operation, 'failed');
      return;
    }
    delete operation.code;
    state = 'confirming';
    try {
      const confirmed = accountState(await operation.rpc.read());
      if (Date.now() >= operation.expiresAt) await finish(operation, 'expired', true);
      else await finish(operation, confirmed);
    } catch {
      await finish(operation, 'unavailable');
    }
  }

  async function run(action, sessionDeadline) {
    if (current) return snapshot();
    const operation = { earlyCompletions: [] };
    current = operation;
    state = 'checking';
    try {
      operation.rpc = appServer(spawnChild(), notice => { void completed(operation, notice); },
        () => { void finish(operation, 'unavailable'); }, rpcMs);
      await operation.rpc.initialize();
      const before = accountState(await operation.rpc.read());
      if (operation.finishing) return snapshot();
      const eligible = action === 'start' && before === 'auth-required' ||
        action === 'reauth' && before === 'auth-recognized';
      if (!eligible || Date.now() >= sessionDeadline) {
        await finish(operation, before);
        return snapshot();
      }

      state = 'starting';
      const expiresAt = Math.min(Date.now() + challengeMs, sessionDeadline);
      const result = await operation.rpc.start();
      if (operation.finishing) return snapshot();
      if (typeof result?.loginId === 'string' && /^[\w-]{1,128}$/.test(result.loginId)) {
        operation.loginId = result.loginId;
      }
      if (result?.type !== 'chatgptDeviceCode' || result.verificationUrl !== deviceUrl ||
          typeof result.userCode !== 'string' || !/^[A-Z0-9-]{4,32}$/i.test(result.userCode) ||
          !operation.loginId) {
        await finish(operation, 'unavailable', true);
      } else if (Date.now() >= expiresAt) {
        await finish(operation, 'expired', true);
      } else {
        operation.code = result.userCode;
        operation.expiresAt = expiresAt;
        state = 'waiting';
        operation.timer = setTimeout(() => { void finish(operation, 'expired', true); }, expiresAt - Date.now());
        const early = operation.earlyCompletions.find(notice => notice.loginId === operation.loginId);
        operation.earlyCompletions.length = 0;
        if (early) await completed(operation, early);
      }
    } catch {
      await finish(operation, 'unavailable', true);
    }
    return snapshot();
  }

  async function cancel() {
    // A confirmation read may be in flight. The matching completion already ended login polling.
    if (current) await finish(current, 'cancelled', state === 'waiting');
    return snapshot();
  }

  return { snapshot, run, cancel };
}
