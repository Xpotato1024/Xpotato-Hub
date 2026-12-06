#!/usr/bin/env node
import { X509Certificate } from 'node:crypto';
import { closeSync, lstatSync, openSync, readFileSync, realpathSync } from 'node:fs';
import { isAbsolute, join, relative, sep } from 'node:path';
import { launchCodex, runOnce } from './runner.mjs';
import { httpsEndpoint, runnerRequest } from './transport.mjs';
import { openOutbox } from './sqlite.mjs';
import { fields } from './protocol.mjs';
import { watchRunner } from './watch.mjs';
import { createGitPreflight } from './git-preflight.mjs';
import { inventoryFromConfig, runnerOutboxName } from './workspace-inventory.mjs';

const usage = `Pilot only: node cli.mjs <absolute Runner config JSON> <fingerprint|join|status|run|watch>
  node cli.mjs <absolute Runner config JSON> workspace-inventory <attempt UUID>
  join reads the invitation token from stdin. run handles one assignment.
  watch polls in the foreground until Ctrl+C or an uncertain start.`;

function absolute(path) {
  if (typeof path !== 'string' || !isAbsolute(path)) throw new Error('Config paths must be absolute');
  return path;
}

function nested(parent, path) {
  const child = relative(parent, path);
  return child === '' || (child !== '..' && !child.startsWith('..' + sep) && !isAbsolute(child));
}

function loadConfig(path) {
  const data = JSON.parse(readFileSync(absolute(path), 'utf8').replace(/^\uFEFF/u, ''));
  const paths = ['caFile', 'certFile', 'keyFile', 'executable', 'codexHome', 'workspaceRoot', 'stateDir'];
  fields(data, ['url', ...paths, ...(Object.hasOwn(data ?? {}, 'gitPreflight') ? ['gitPreflight'] : [])]);
  for (const name of paths) absolute(data[name]);
  const url = httpsEndpoint(data.url).origin;
  const ca = readFileSync(data.caFile);
  const cert = readFileSync(data.certFile);
  const key = readFileSync(data.keyFile);
  const fingerprint = new X509Certificate(cert).fingerprint256;
  return { ...data, url, ca, cert, key, fingerprint };
}

function prepareOutbox(config, configPath) {
  for (const name of ['codexHome', 'workspaceRoot', 'stateDir']) {
    config[name] = realpathSync(config[name]);
    if (!lstatSync(config[name]).isDirectory()) throw new Error(`${name} must be a directory`);
  }
  for (const directory of [config.stateDir, config.codexHome]) {
    if (nested(config.workspaceRoot, directory) || nested(directory, config.workspaceRoot)) {
      throw new Error('Use separate workspace, Codex home and Runner state directories');
    }
  }
  for (const path of [config.keyFile, configPath]) {
    const real = realpathSync(path);
    if (nested(config.workspaceRoot, real) || nested(config.codexHome, real)) {
      throw new Error('Keep Runner credentials and config outside the workspace and Codex home');
    }
  }
  if (nested(config.codexHome, config.stateDir) || nested(config.stateDir, config.codexHome)) {
    throw new Error('Keep Runner state outside the Codex home');
  }
  if (!/\.exe$/iu.test(config.executable) || !lstatSync(config.executable).isFile()) {
    throw new Error('Use a fixed Codex .exe path');
  }
  const path = join(config.stateDir, runnerOutboxName(config));
  try {
    closeSync(openSync(path, 'wx', 0o600));
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
  }
  if (!lstatSync(path).isFile()) throw new Error('Runner database must be a regular file');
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

async function main([configPath, command, ...extra]) {
  if (configPath === '--help' || configPath === undefined) {
    console.log(usage);
    return;
  }
  if (command === 'workspace-inventory' && extra.length === 1) {
    console.log(JSON.stringify(inventoryFromConfig(configPath, extra[0])));
    return;
  }
  if (extra.length || !['fingerprint', 'join', 'status', 'run', 'watch'].includes(command)) throw new Error(usage);
  const config = loadConfig(configPath);
  const request = (action, body) => runnerRequest(config, action, body);
  if (command === 'fingerprint') {
    console.log(config.fingerprint);
    return;
  }
  if (command === 'run' || command === 'watch') {
    const launchGit = config.gitPreflight === undefined ? undefined : createGitPreflight(config.gitPreflight);
    const outbox = prepareOutbox(config, configPath);
    const controller = new AbortController();
    const stop = () => controller.abort();
    if (command === 'watch') process.on('SIGINT', stop);
    try {
      const { signal } = controller;
      const step = () => runOnce(request, outbox, (task) => launchCodex(config, task, signal), { launchGit, signal });
      const report = (outcome) => console.log(JSON.stringify(outcome));
      const outcome = command === 'watch' ? await watchRunner(step, { signal, report }) : await step();
      report(outcome);
      if (command === 'watch' && outcome.state === 'start-uncertain') process.exitCode = 2;
    } finally {
      outbox.close();
      if (command === 'watch') process.off('SIGINT', stop);
    }
    return;
  }
  console.log(JSON.stringify(command === 'join' ? await request('join', { token: await invitationFromStdin() }) : await request('status')));
}

main(process.argv.slice(2)).catch((error) => {
  console.error(error.startUncertain ? 'Start acknowledgement unavailable' : error.message);
  process.exitCode = 1;
});
