#!/usr/bin/env node
import { closeSync, lstatSync, openSync, readFileSync, realpathSync } from 'node:fs';
import { isIP } from 'node:net';
import { isAbsolute } from 'node:path';
import { openHub } from './storage.mjs';
import { createRunnerServer } from './transport.mjs';
import { sumBrief } from './protocol.mjs';
import { readReviewFile } from './document-review.mjs';
import { SCHEDULE_TICK_MS } from './schedule.mjs';
import { localPath } from './workspace-paths.mjs';

const usage = `Pilot only: node hub.mjs <absolute SQLite path> <command>
  init
  serve <loopback or Tailnet IPv4> <port> <absolute server key PEM> <absolute server cert PEM> [--enable-schedules]
  invite <runner>
  approve <runner> <SHA-256 certificate fingerprint>
  bind-windows-provider-target <runner> <SHA-256 certificate fingerprint> <endpoint-id> <profile-id>
  approve-review <runner> <SHA-256 certificate fingerprint>
  approve-git <runner> <SHA-256 certificate fingerprint> <repo-id>
  revoke <runner>
  dispatch <runner> <work-id> <"integer, integer, ...">
  dispatch-review <runner> <work-id> <absolute local .md or .txt file>
  dispatch-git <runner> <work-id> <repo-id> <expected-full-commit-sha>
  reconcile <runner> <work-id> <attempt-id> <not-started-confirmed|stopped-confirmed> <reason>
  schedule-create <schedule-id> <runner> <first-due-UTC> <interval-seconds>
  schedule-list [schedule-id]
  schedule-disable <schedule-id>
  inspect`;

function absolute(path) {
  if (!path || !isAbsolute(path)) throw new Error('Expected an absolute path');
  return path;
}

async function main([dbPath, command, ...args]) {
  if (dbPath === '--help' || dbPath === undefined) {
    console.log(usage);
    return;
  }
  const arity = { init: [0], serve: [4, 5], invite: [1], approve: [2], 'approve-review': [2],
    revoke: [1], dispatch: [3], 'dispatch-review': [3], 'approve-git': [3], 'dispatch-git': [4], reconcile: [5], inspect: [0],
    'schedule-create': [4], 'schedule-list': [0, 1], 'schedule-disable': [1], 'bind-windows-provider-target': [4] };
  if (!Object.hasOwn(arity, command) || !arity[command].includes(args.length)
    || (command === 'serve' && args.length === 5 && args[4] !== '--enable-schedules')) throw new Error(usage);
  absolute(dbPath);
  if (command === 'init') closeSync(openSync(dbPath, 'wx', 0o600));
  const stat = lstatSync(dbPath);
  if (!stat.isFile()) throw new Error('Hub database must be a regular file');
  if (command === 'bind-windows-provider-target' &&
      (stat.nlink !== 1 || localPath(dbPath) !== localPath(realpathSync.native(dbPath)))) {
    throw new Error('Expected the canonical path of an existing Runner queue');
  }
  const hub = openHub(dbPath);
  try {
    if (command === 'serve') {
      const [host, port, key, cert, enableSchedules] = args;
      const [first, second] = host.split('.').map(Number);
      const allowed = host === '127.0.0.1' || (first === 100 && second >= 64 && second <= 127);
      if (isIP(host) !== 4 || !allowed || !/^(?:0|[1-9][0-9]{3,4})$/u.test(port)
        || (Number(port) !== 0 && Number(port) < 1024) || Number(port) > 65535) throw new Error('Invalid pilot listen address or port');
      const server = createRunnerServer(hub, { key: readFileSync(absolute(key)), cert: readFileSync(absolute(cert)) });
      const tick = () => {
        try {
          hub.tickSchedules();
        } catch (error) {
          console.error(`Schedule tick failed: ${error.message}`);
        }
      };
      let timer;
      try {
        await new Promise((resolve, reject) => {
          server.once('error', reject);
          server.once('close', resolve);
          server.listen(Number(port), host, () => {
            console.log(`Pilot Runner HTTPS: https://${host}:${server.address().port}/runner/v1/`);
            if (enableSchedules) {
              tick();
              timer = setInterval(tick, SCHEDULE_TICK_MS).unref();
            }
          });
        });
      } finally {
        clearInterval(timer);
      }
      return;
    }
    if (command === 'init') console.log(JSON.stringify({ state: 'initialized' }));
    else if (command === 'bind-windows-provider-target') console.log(JSON.stringify(hub.bindWindowsProviderTarget(...args)));
    else if (command === 'dispatch') console.log(JSON.stringify(hub.dispatch(args[0], args[1], sumBrief(args[2]))));
    else if (command === 'approve-review') console.log(JSON.stringify(hub.approveReview(...args)));
    else if (command === 'dispatch-review') console.log(JSON.stringify(hub.dispatchReview(args[0], args[1], readReviewFile(args[2]))));
    else if (command === 'approve-git') console.log(JSON.stringify(hub.approveGit(...args)));
    else if (command === 'dispatch-git') console.log(JSON.stringify(hub.dispatchGit(...args)));
    else if (command === 'schedule-create') console.log(JSON.stringify(hub.createSchedule(...args)));
    else if (command === 'schedule-list') console.log(JSON.stringify(hub.listSchedules(...args)));
    else if (command === 'schedule-disable') console.log(JSON.stringify(hub.disableSchedule(...args)));
    else console.log(JSON.stringify(hub[command](...args)));
  } finally {
    hub.close();
  }
}

main(process.argv.slice(2)).catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});
