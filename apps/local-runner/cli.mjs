#!/usr/bin/env node
import { X509Certificate } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { closeSync, lstatSync, openSync, readFileSync } from 'node:fs';
import { isAbsolute, join, parse } from 'node:path';
import { launchCodex, runOnce } from './runner.mjs';
import { httpsEndpoint, runnerRequest } from './transport.mjs';
import { openOutbox } from './sqlite.mjs';
import { fields, validId } from './protocol.mjs';
import { hostMemoryTask } from './host-memory-task.mjs';
import { watchRunner } from './watch.mjs';
import { createGitPreflight } from './git-preflight.mjs';
import { fixedGitObserver } from './fixed-git-observer.mjs';
import { inventoryFromConfig, runnerOutboxName } from './workspace-inventory.mjs';
import { workspaceAllocation } from './workspace-allocation.mjs';
import { inspect, localPath } from './workspace-paths.mjs';

const MAX_RESULT_RECEIPTS = 16;

const usage = `Pilot only: node cli.mjs <absolute Runner config JSON> <fingerprint|join|status|run|watch>
  node cli.mjs <Runner 設定 JSON の絶対パス> <run-host-memory|watch-host-memory>
  node cli.mjs <absolute Runner config JSON> workspace-config
  node cli.mjs <absolute Runner config JSON> workspace-inventory <attempt UUID>
  メモリ採取には url、caFile、certFile、keyFile、stateDir を指定します。
  run-host-memory は割り当てを 1 件処理し、watch-host-memory は前面で監視します。
  join reads the invitation token from stdin. run handles one assignment.
  watch polls in the foreground until Ctrl+C or an uncertain start.`;

function absolute(path) {
  if (typeof path !== 'string' || !isAbsolute(path)) throw new Error('Config paths must be absolute');
  return path;
}

function readConfig(path, localOnly = false, hostMemory = false) {
  const configPath = localOnly ? localPath(path) : absolute(path);
  if (localOnly) inspect(configPath, 'isFile');
  const data = JSON.parse(readFileSync(configPath, 'utf8').replace(/^\uFEFF/u, ''));
  if (hostMemory) {
    const transportPaths = ['caFile', 'certFile', 'keyFile'];
    const paths = [...transportPaths, 'stateDir'];
    fields(data, ['url', ...paths]);
    for (const name of paths) data[name] = localPath(data[name]);
    for (const name of transportPaths) inspect(data[name], 'isFile');
    return data;
  }
  const paths = ['caFile', 'certFile', 'keyFile', 'executable', 'workspaceRoot', 'stateDir'];
  if (Object.hasOwn(data ?? {}, 'codexHome')) paths.push('codexHome');
  const optional = ['gitPreflight', 'workspaceBudgetBytes'].filter((name) => Object.hasOwn(data ?? {}, name));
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
    if (parse(config.stateDir).root === config.stateDir) throw new Error('Runner の状態保存先が不正です');
    inspect(config.stateDir, 'isDirectory');
  } else if (!/\.exe$/iu.test(config.executable) || !lstatSync(config.executable).isFile()) {
    throw new Error('Use a fixed Codex .exe path');
  }
  if (!hostMemory && config.codexHome === undefined) inspect(config.stateDir, 'isDirectory');
  const path = join(config.stateDir, runnerOutboxName(config));
  try {
    closeSync(openSync(path, 'wx', 0o600));
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
  }
  if (hostMemory || config.codexHome === undefined) inspect(path, 'isFile');
  else if (!lstatSync(path).isFile()) throw new Error('Runner database must be a regular file');
  return openOutbox(path);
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

export async function runRunnerCli([configPath, command, ...extra], { resolveTrustedObservationBinding } = {}) {
  if (configPath === '--help' || configPath === undefined) {
    console.log(usage);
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
  const hostMemory = command === 'run-host-memory' || command === 'watch-host-memory';
  if (extra.length || (!hostMemory && !['fingerprint', 'join', 'status', 'run', 'watch'].includes(command))) {
    throw new Error(usage);
  }
  const running = command === 'run' || command === 'watch';
  const settings = readConfig(configPath, running || hostMemory, hostMemory);
  const allocation = running ? workspaceAllocation(settings, configPath) : undefined;
  const config = loadCredentials({ ...settings, ...allocation?.paths });
  const request = (action, body) => runnerRequest(config, action, body);
  if (command === 'fingerprint') {
    console.log(config.fingerprint);
    return;
  }
  if (running || hostMemory) {
    const openGitObservation = typeof resolveTrustedObservationBinding === 'function'
      ? fixedGitObserver(resolveTrustedObservationBinding) : null;
    const launchGit = config.gitPreflight === undefined ? undefined : createGitPreflight(config.gitPreflight);
    const outbox = prepareOutbox(config, hostMemory);
    const controller = new AbortController();
    const stop = () => controller.abort();
    const watch = command === 'watch' || command === 'watch-host-memory';
    if (watch) process.on('SIGINT', stop);
    try {
      const { signal } = controller;
      let capability;
      const launch = hostMemory ? undefined : (task) => launchCodex(config, task, signal, allocation);
      const step = async () => {
        if (hostMemory && (!capability || capability.expiresAt <= Date.now() + 60_000)) {
          try {
            const reply = await request('host-memory-opt-in', {
              hostMemoryProfile: hostMemoryTask.wireProfile,
            });
            fields(reply, ['runner', 'profile', 'expiresAt']);
            if (!validId(reply.runner) || reply.profile !== hostMemoryTask.wireProfile ||
                !Number.isSafeInteger(reply.expiresAt) || reply.expiresAt <= Date.now()) {
              throw new Error('メモリ採取の応答が不正です');
            }
            capability = reply;
          } catch {
            throw new Error('メモリ採取を有効にできませんでした');
          }
        }
        // Receipt diagnostics are bounded; the Hub ledger remains authoritative.
        const resultReceipts = [];
        let resultReceiptCount = 0;
        let outcome;
        try {
          outcome = await runOnce(request, outbox, launch, {
            signal,
            ...(hostMemory ? {hostMemoryEnabled:true} : {
              launchGit, beforeCodexStart:allocation.checkAttempt,
              ...(typeof openGitObservation === 'function' && {
                openGitObservation:(descriptor, launchSignal) => openGitObservation({config, ...descriptor}, launchSignal),
              }),
            }),
            onResultReceipt(receipt) {
              resultReceiptCount++;
              if (resultReceipts.length < MAX_RESULT_RECEIPTS) resultReceipts.push(receipt);
            },
          });
        } catch (error) {
          if (!resultReceiptCount) throw error;
          console.log(JSON.stringify({state:'step-failed', runnerFingerprint:config.fingerprint,
            resultReceiptCount, resultReceipts}));
          // Preserve watch retry decisions without exposing an underlying error body.
          throw Object.assign(new Error('Runner step failed'), {
            status:error?.status, startUncertain:error?.startUncertain,
          });
        }
        return resultReceiptCount
          ? { ...outcome, runnerFingerprint: config.fingerprint, resultReceiptCount, resultReceipts }
          : outcome;
      };
      const report = (outcome) => console.log(JSON.stringify(outcome));
      const outcome = watch ? await watchRunner(step, { signal, report }) : await step();
      report(outcome);
      if (watch && outcome.state === 'start-uncertain') process.exitCode = 2;
      if (command === 'run' && outcome.state === 'waiting-for-workspace-capacity') process.exitCode = 1;
    } finally {
      outbox.close();
      if (watch) process.off('SIGINT', stop);
    }
    return;
  }
  console.log(JSON.stringify(command === 'join' ? await request('join', { token: await invitationFromStdin() }) : await request('status')));
}

export function runDefaultRunnerCli() {
  return runRunnerCli(process.argv.slice(2)).catch((error) => {
  console.error(error.startUncertain ? 'Start acknowledgement unavailable' : error.message);
    process.exitCode = 1;
  });
}
if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) runDefaultRunnerCli();
