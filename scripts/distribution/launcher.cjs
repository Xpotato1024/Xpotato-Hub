'use strict';
const { createRequire } = require('node:module');
const { getAsset, getAssetKeys, isSea } = require('node:sea');
const { mkdirSync, mkdtempSync, realpathSync, rmSync, statSync, writeFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { dirname, join, parse: parsePath } = require('node:path');

const usage = [
  'Usage: xpotato-hub.exe --data <existing JSON file> [--port <0 or 1024-65535>] [--device-profiles <absolute local JSON file>]',
  '       xpotato-hub.exe provider [--port <0 or 1024-65535>]',
  '       xpotato-hub.exe init --data <absolute new JSON file>',
  '       xpotato-hub.exe intake capture PRIVATE_DIR COMMAND_ID | get PRIVATE_DIR CANDIDATE_ID',
].join('\n');

function parse(args, providerMode) {
  const options = new Map();
  const allowed = providerMode ? ['--port'] : ['--data', '--port', '--device-profiles'];
  for (let index = 0; index < args.length; index += 2) {
    const [flag, value] = [args[index], args[index + 1]];
    if (!allowed.includes(flag) || options.has(flag) || !value || value.startsWith('--')) return;
    options.set(flag, value);
  }
  const port = options.get('--port') ?? '4317';
  if ((providerMode || options.has('--data')) && /^\d{1,5}$/.test(port) && (+port === 0 || (+port >= 1024 && +port <= 65535))) {
    return { data: options.get('--data'), port: Number(port), deviceProfilesPath: options.get('--device-profiles') };
  }
}

function fail(message) {
  console.error(message);
  process.exitCode = 1;
}

function initialize(args) {
  const [flag, dataPath] = args;
  if (args.length !== 2 || flag !== '--data' || !dataPath) return fail(usage);

  // Windows also treats a single leading slash as absolute, relative to the current drive.
  const { root, base } = parsePath(dataPath);
  if (root.length <= 1 || !base || /^[\\/]{2}\.[\\/]/.test(root) || dataPath.slice(root.length).includes(':')) {
    return fail(usage);
  }

  const now = new Date().toISOString();
  const data = {
    schemaVersion: 1,
    revision: 1,
    seededAt: now,
    updatedAt: now,
    sourceNote: '',
    sourceThread: null,
    tasks: [],
    history: [],
  };
  try {
    writeFileSync(dataPath, JSON.stringify(data, null, 2) + '\n', { encoding: 'utf8', flag: 'wx' });
  } catch {
    fail('Could not initialize Hub data. The --data path must name a new file in an existing directory.');
  }
}

async function main(args) {
  if (args.length === 1 && ['--help', '-h'].includes(args[0])) return console.log(usage);
  const mcp = args[0] === 'mcp';
  const init = args[0] === 'init';
  const intake = args[0] === 'intake';
  const providerMode = args[0] === 'provider';
  const options = mcp || init || intake ? undefined : parse(providerMode ? args.slice(1) : args, providerMode);
  if (!mcp && !init && !intake && !options) return fail(usage);
  if (!isSea()) return fail('Run the built Windows executable.');
  if (init) return initialize(args.slice(1));

  const shutdown = new AbortController();
  const stop = () => shutdown.abort();
  const signals = mcp || intake ? [] : ['SIGINT', 'SIGTERM', 'SIGBREAK'];
  for (const signal of signals) process.on(signal, stop);
  let work;
  let startup;
  let error = 'Could not unpack or load the embedded application.';
  try {
    work = mkdtempSync(join(tmpdir(), 'hub-sea-run-'));
    // The build supplies these keys from its fixed source allowlist.
    for (const name of getAssetKeys()) {
      if (intake && !name.startsWith('apps/local-hub/intake-')) continue;
      const path = join(work, name);
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, Buffer.from(getAsset(name)), { flag: 'wx' });
    }
    if (intake) {
      const entry = join(work, 'apps/local-hub/intake-cli.mjs');
      const { runTaskIntake } = createRequire(entry)(entry);
      process.exitCode = await runTaskIntake(args.slice(1), { command: 'xpotato-hub.exe intake' });
      return;
    }

    const fromApp = createRequire(join(work, 'apps/local-hub/server.mjs'));
    if (mcp) {
      const { runReadOnlyStdio } = fromApp('./mcp/stdio-readonly.mjs');
      error = 'Read-only MCP stdio transport failed.';
      await runReadOnlyStdio(args.slice(1));
      return;
    }

    const { createInstalledHubStartup } = fromApp('./registered-review-lifecycle.mjs');

    let dataPath;
    if (!providerMode) {
      const { loadData } = fromApp('./storage/store.mjs');
      error = 'The --data file must exist and contain valid Hub data.';
      dataPath = realpathSync(options.data);
      if (!statSync(dataPath).isFile()) throw new Error();
      await loadData(dataPath);
    }
    startup = createInstalledHubStartup(shutdown.signal);
    const started = await startup.start({ dataPath, executable: process.execPath, port: options.port,
      deviceProfilesPath: options.deviceProfilesPath, providerMode });
    if (!started) return;
    const { server, bridge, lifetime } = started;
    if (!shutdown.signal.aborted) {
      console.log(`Xpotato Hub: http://127.0.0.1:${server.address().port}/project/`);
      if (bridge) console.log(`Registered Runner HTTPS: https://127.0.0.1:${bridge.server.address().port}/runner/v1/`);
    }
    await lifetime.catch(error => { if (error.name !== 'AbortError') throw error; });
  } catch {
    fail(startup?.failureMessage ?? error);
  } finally {
    try {
      // Preserve the cleanup wait for modes that do not create a Web lifecycle.
      await (startup?.stop() ?? Promise.all([undefined]));
      if (work) rmSync(work, { recursive: true, force: true });
    } catch {
      fail('Could not remove the temporary application files.');
    } finally {
      for (const signal of signals) process.off(signal, stop);
    }
  }
}

main(process.argv.slice(2));
