import { createHash } from 'node:crypto';
import { lstatSync, realpathSync } from 'node:fs';
import { open } from 'node:fs/promises';
import { basename, join, parse } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { codexChild } from './codex-app-server.mjs';
import { deviceLogin } from './codex-device-login.mjs';
import { fields, validProviderTargetId } from './protocol.mjs';
import { codexLoginAction, codexLoginLifetime } from './provider-codex-login-contract.mjs';
import { PROVIDER_RELEASE_CATALOG } from './provider-release-catalog.mjs';
import { createWindowsExecutionReader } from './provider-windows-execution.mjs';
import { identity, inspect, localPath, version } from './workspace-paths.mjs';

const release = PROVIDER_RELEASE_CATALOG.find(item => item.provider === 'codex');
const unavailable = () => new Error('Codex device login unavailable');

export async function prepareCodexLogin(config, offer, signal) {
  const { executable, codexHome } = config;
  if (codexHome !== offer.codexHome ||
      localPath(executable) !== executable || basename(executable).toLowerCase() !== 'codex.exe' ||
      localPath(codexHome) !== codexHome || parse(codexHome).root === codexHome) throw unavailable();
  const windowsDirectory = process.env.SystemRoot;
  const powershell = join(localPath(windowsDirectory), 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  if (realpathSync.native(String.raw`\\?\GLOBALROOT\SystemRoot\System32\WindowsPowerShell\v1.0\powershell.exe`) !== realpathSync.native(powershell)) {
    throw unavailable();
  }
  const readExecution = createWindowsExecutionReader({ windowsDirectory, expectedExecution: {
    executionIdentity: offer.executionIdentity, profileId: offer.profileId, installMode: 'user', userDataDirectory: codexHome,
  } });
  if (!readExecution()) throw unavailable();
  const directoryStamp = identity(inspect(codexHome, 'isDirectory'));
  const before = inspect(executable, 'isFile');
  const executableStamp = version(before);
  if (before.size !== BigInt(release.size)) throw unavailable();
  const file = await open(executable, 'r');
  try {
    if (version(await file.stat({ bigint: true })) !== executableStamp) throw unavailable();
    const hash = createHash(release.algorithm);
    for await (const chunk of file.createReadStream({ autoClose: false, end: release.size - 1, signal })) hash.update(chunk);
    if (hash.digest('hex') !== release.digest || version(await file.stat({ bigint: true })) !== executableStamp) {
      throw unavailable();
    }
  } finally {
    await file.close();
  }
  const isCurrent = () => {
    try {
      return version(lstatSync(executable, { bigint: true })) === executableStamp &&
        identity(lstatSync(codexHome, { bigint: true })) === directoryStamp;
    } catch {
      return false;
    }
  };
  if (!isCurrent()) throw unavailable();
  return {
    isCurrent,
    spawnChild() {
      if (!readExecution() || version(inspect(executable, 'isFile')) !== executableStamp || !isCurrent()) throw unavailable();
      return codexChild(executable, codexHome);
    },
  };
}

export function createCodexLoginPoll(request, prepare, {
  signal, wait = () => delay(1000, undefined, { signal }), report = () => {},
} = {}) {
  let pollFailed = false;
  let profile;
  let adapter;

  async function runAttempt(offer) {
    fields(offer, ['attemptId', 'deadline']);
    const { attemptId, deadline } = offer;
    if (typeof attemptId !== 'string' || !/^[0-9a-f-]{36}$/u.test(attemptId) ||
        !Number.isSafeInteger(deadline) || deadline <= Date.now() || deadline > Date.now() + codexLoginLifetime) throw unavailable();

    const reportAttempt = async (state, challenge) => {
      const ack = await request(codexLoginAction, { attemptId, state, ...challenge });
      fields(ack, ['accepted']);
      if (ack.accepted !== true) throw unavailable();
    };
    if (signal?.aborted || deadline <= Date.now()) return;
    await reportAttempt('starting');
    if (signal?.aborted || deadline <= Date.now()) return;
    const login = deviceLogin(adapter.spawnChild, { completionState: 'completed', async canStart() {
      await reportAttempt('starting');
      return !signal?.aborted && adapter.isCurrent();
    } });
    const run = login.run('start', deadline);
    try {
      while (!signal?.aborted && Date.now() < deadline) {
        const { state, busy, code, expiresAt } = login.snapshot();
        if (!adapter.isCurrent()) {
          await login.cancel();
          await reportAttempt('unavailable');
          return;
        }
        if (state === 'waiting') await reportAttempt(state, { code, expiresAt });
        else if (state === 'confirming') await reportAttempt(state);
        else if (!busy && !['checking', 'starting'].includes(state)) {
          await reportAttempt(state === 'auth-recognized' ? 'already-signed-in' : state === 'cancelled' ? 'failed' : state);
          return;
        } else if (state === 'checking' || state === 'starting') await reportAttempt('starting');
        await wait();
      }
    } finally {
      await login.cancel();
      await run;
    }
  }

  return async function poll() {
    if (signal?.aborted) return;
    try {
      if (!adapter?.isCurrent()) {
        profile = await request(codexLoginAction, { state: 'probe' });
        fields(profile, ['profileId', 'executionIdentity', 'codexHome', 'profileToken']);
        if (!validProviderTargetId(profile.profileId) || typeof profile.executionIdentity !== 'string' ||
            typeof profile.codexHome !== 'string' || !/^[0-9a-f-]{36}$/u.test(profile.profileToken)) throw unavailable();
        adapter = await Promise.resolve().then(() => prepare(profile)).catch(() => null);
      }
      if (signal?.aborted) return;
      const offer = await request(codexLoginAction, {
        state: adapter?.isCurrent() ? 'ready' : 'unavailable', profileToken: profile.profileToken,
      });
      if (Object.keys(offer).length && !signal?.aborted) await runAttempt(offer);
      pollFailed = false;
    } catch (error) {
      adapter = undefined;
      // The route is optional. Revoked or expired attempts are never resumed.
      if (signal?.aborted || [403, 404, 409].includes(error.status)) {
        pollFailed = false;
        return;
      }
      if (!pollFailed) report({ state: 'provider-login-unavailable' });
      pollFailed = true;
    }
  };
}
