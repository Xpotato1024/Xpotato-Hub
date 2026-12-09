#!/usr/bin/env node
import { X509Certificate } from 'node:crypto';
import { closeSync, lstatSync, openSync, readFileSync } from 'node:fs';
import { isAbsolute, join, parse } from 'node:path';
import { launchCodex, runOnce } from './runner.mjs';
import { httpsEndpoint, runnerRequest } from './transport.mjs';
import { openOutbox } from './sqlite.mjs';
import { fields, validId } from './protocol.mjs';
import { hostMemoryTask } from './host-memory-task.mjs';
import { watchRunner } from './watch.mjs';
import { createGitPreflight } from './git-preflight.mjs';
import { inventoryFromConfig, runnerOutboxName } from './workspace-inventory.mjs';
import { workspaceAllocation } from './workspace-allocation.mjs';
import { inspect, localPath } from './workspace-paths.mjs';
import { createConfiguredCorrection } from './registered-correction.mjs';
import { createCodexLoginPoll, prepareCodexLogin } from './provider-codex-login.mjs';
import { isRunnerObservationProvider, runWindowsProviderObservation } from './provider-observe-windows.mjs';

const usage = `Pilot only: node cli.mjs <absolute Runner config JSON> <fingerprint|join|status|run|watch>
  node cli.mjs <absolute Runner config JSON> <run-host-memory|watch-host-memory>
  node cli.mjs <absolute Runner config JSON> provider-registration-status
  node cli.mjs provider-observe <google-antigravity|anthropic>
  node cli.mjs <absolute Runner config JSON> workspace-config
  node cli.mjs <absolute Runner config JSON> workspace-inventory <attempt UUID>
  fingerprint, join and status accept a config with only url, caFile, certFile and keyFile.
  Host-memory commands require only url, caFile, certFile, keyFile and stateDir.
  join reads the invitation token from stdin. run handles one assignment.
  run-host-memory handles one host-memory assignment.
  watch and watch-host-memory poll in the foreground until Ctrl+C or an uncertain start.`;

function absolute(path) {
  if (typeof path !== 'string' || !isAbsolute(path)) throw new Error('Config paths must be absolute');
  return path;
}

function readConfig(path, localOnly = false, enrollment = false, hostMemory = false) {
  const configPath = localOnly ? localPath(path) : absolute(path);
  if (localOnly) inspect(configPath, 'isFile');
  const data = JSON.parse(readFileSync(configPath, 'utf8').replace(/^\uFEFF/u, ''));
  const transportPaths = ['caFile', 'certFile', 'keyFile'];
  if (hostMemory) {
    const paths = [...transportPaths, 'stateDir'];
    fields(data, ['url', ...paths]);
    for (const name of paths) data[name] = localPath(data[name]);
    for (const name of transportPaths) inspect(data[name], 'isFile');
    return data;
  }
  const executionPaths = ['executable', 'codexHome', 'workspaceRoot', 'stateDir'];
  const optional = ['gitPreflight', 'workspaceBudgetBytes', 'registeredCorrection']
    .filter((name) => Object.hasOwn(data ?? {}, name));
  const transportOnly = enrollment && optional.length === 0 &&
    !executionPaths.some((name) => Object.hasOwn(data ?? {}, name));
  const paths = transportOnly ? transportPaths : [...transportPaths, ...executionPaths];
  fields(data, ['url', ...paths, ...optional]);
  for (const name of paths) absolute(data[name]);
  return data;
}

function loadCredentials(data) {
  const url = httpsEndpoint(data.url).origin;
  const ca = readFileSync(data.caFile);
  const cert = readFileSync(data.certFile);
  const key = readFileSync(data.keyFile);
  const fingerprint = new X509Certificate(cert).fingerprint256;
  return { ...data, url, ca, cert, key, fingerprint };
}

function prepareOutbox(config, hostMemory = false) {
  if (hostMemory) {
    if (parse(config.stateDir).root === config.stateDir) throw new Error('Unsafe or changed Runner path');
    inspect(config.stateDir, 'isDirectory');
  } else if (!/\.exe$/iu.test(config.executable) || !lstatSync(config.executable).isFile()) {
    throw new Error('Use a fixed Codex .exe path');
  }
  const name = runnerOutboxName(config);
  const path = join(config.stateDir, config.registeredCorrection === undefined ? name : 'correction-' + name);
  try {
    closeSync(openSync(path, 'wx', 0o600));
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
  }
  if (hostMemory) inspect(path, 'isFile');
  else if (!lstatSync(path).isFile()) throw new Error('Runner database must be a regular file');
  try {
    return openOutbox(path);
  } catch (error) {
    if (process.platform === 'win32' &&
        error?.code === 'ERR_SQLITE_ERROR' &&
        Number.isInteger(error.errcode) &&
        (error.errcode & 0xff) === 14) { // SQLITE_CANTOPEN, including extended codes
      error.message = 'Unable to open the Runner database. Choose a shorter approved Runner state location or check its permissions.';
    }
    throw error;
  }
}

async function invitationFromStdin() {
  if (process.stdin.isTTY) throw new Error('Pipe the invitation securely through stdin');
  let input = '';
  for await (const chunk of process.stdin.setEncoding('utf8')) {
    input += chunk;
    if (input.length > 64) throw new Error('Invalid invitation input');
  }
  const token = input.trim();
  if (!/^[A-Za-z0-9_-]{43}$/u.test(token)) throw new Error('Invalid invitation input');
  return token;
}

async function main([configPath, command, ...extra]) {
  if (configPath === '--help' || configPath === undefined) {
    console.log(usage);
    return;
  }
  if (configPath === 'provider-observe') {
    if (extra.length || !isRunnerObservationProvider(command)) {
      throw new Error('Usage: provider-observe <google-antigravity|anthropic>');
    }
    const result = await runWindowsProviderObservation(command);
    if (result.recorded !== true) throw new Error('Registered provider observation unavailable');
    console.log(JSON.stringify({ recorded: true }));
    return;
  }
  if (command === 'workspace-inventory' && extra.length === 1) {
    console.log(JSON.stringify(inventoryFromConfig(configPath, extra[0])));
    return;
  }
  if (command === 'workspace-config' && !extra.length) {
    let settings;
    try {
      settings = readConfig(configPath, true);
    } catch {
      throw new Error('Workspace configuration unavailable: check the local Runner config JSON');
    }
    const diagnostic = workspaceAllocation(settings, configPath).diagnose();
    console.log(JSON.stringify(diagnostic));
    if (!diagnostic.budgetSatisfied) process.exitCode = 1;
    return;
  }
  const providerStatus = command === 'provider-registration-status';
  const hostMemory = command === 'run-host-memory' || command === 'watch-host-memory';
  if (extra.length || (!hostMemory &&
      !['fingerprint', 'join', 'status', 'run', 'watch', 'provider-registration-status'].includes(command))) {
    throw new Error(usage);
  }
  const running = command === 'run' || command === 'watch';
  const enrollment = ['fingerprint', 'join', 'status'].includes(command);
  const settings = readConfig(configPath, running || hostMemory, enrollment, hostMemory);
  if (providerStatus && httpsEndpoint(settings.url).hostname !== '127.0.0.1') {
    throw new Error('Expected the local registered review HTTPS listener on 127.0.0.1');
  }
  const allocation = running ? workspaceAllocation(settings, configPath) : undefined;
  const config = loadCredentials({ ...settings, ...allocation?.paths });
  const request = (action, body) => runnerRequest(config, action, body);
  if (command === 'fingerprint') {
    console.log(config.fingerprint);
    return;
  }
  if (running || hostMemory) {
    const selectCorrection = config.registeredCorrection === undefined ? undefined
      : createConfiguredCorrection(config, localPath(configPath));
    const launchGit = config.gitPreflight === undefined ? undefined : createGitPreflight(config.gitPreflight);
    const outbox = prepareOutbox(config, hostMemory);
    const controller = new AbortController();
    const stop = () => controller.abort();
    const watch = command === 'watch' || command === 'watch-host-memory';
    const signals = watch ? ['SIGINT', 'SIGTERM', ...(process.platform === 'win32' ? ['SIGBREAK'] : [])] : [];
    for (const signal of signals) process.on(signal, stop);
    try {
      const { signal } = controller;
      let capability;
      const step = hostMemory
        ? async () => {
          if (!capability || capability.expiresAt <= Date.now() + 60_000) {
            try {
              const reply = await request('host-memory-opt-in', {
                hostMemoryProfile: hostMemoryTask.wireProfile,
              });
              fields(reply, ['runner', 'profile', 'expiresAt']);
              if (!validId(reply.runner) || reply.profile !== hostMemoryTask.wireProfile ||
                  !Number.isSafeInteger(reply.expiresAt) || reply.expiresAt <= Date.now()) {
                throw new Error('Invalid host-memory capability');
              }
              capability = reply;
            } catch {
              throw new Error('Host-memory opt-in unavailable');
            }
          }
          return runOnce(request, outbox, undefined, { hostMemoryEnabled: true, signal });
        }
        : () => runOnce(request, outbox, (task) => launchCodex(config, task, signal, allocation), {
          launchGit, signal, beforeCodexStart: allocation.checkAttempt, selectCorrection,
        });
      const report = (outcome) => console.log(JSON.stringify(outcome));
      const pollCodexLogin = command === 'watch' && process.platform === 'win32' && process.arch === 'x64' &&
        httpsEndpoint(config.url).hostname === '127.0.0.1'
        ? createCodexLoginPoll((action, body) => runnerRequest(config, action, body, false, signal),
          profile => prepareCodexLogin(settings, profile, signal), { signal, report })
        : undefined;
      const outcome = watch ? await watchRunner(step, { signal, report, pollCodexLogin }) : await step();
      report(outcome);
      if (watch && outcome.state === 'start-uncertain') process.exitCode = 2;
      if (command === 'run' && outcome.state === 'waiting-for-workspace-capacity') process.exitCode = 1;
    } finally {
      outbox.close();
      for (const signal of signals) process.off(signal, stop);
    }
    return;
  }
  if (providerStatus) {
    const status = await request(command);
    fields(status, ['registered']);
    if (typeof status.registered !== 'boolean') throw new Error('Invalid provider registration status');
    console.log(JSON.stringify(status));
    return;
  }
  console.log(JSON.stringify(command === 'join' ? await request('join', { token: await invitationFromStdin() }) : await request('status')));
}

main(process.argv.slice(2)).catch((error) => {
  console.error(error.startUncertain ? 'Start acknowledgement unavailable' : error.message);
  process.exitCode = 1;
});
