'use strict';
const { createRequire } = require('node:module');
const { getAsset, getAssetKeys, isSea } = require('node:sea');
const { mkdirSync, mkdtempSync, realpathSync, rmSync, statSync, writeFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { dirname, join, parse: parsePath } = require('node:path');

const usage = [
  'Usage: xpotato-hub.exe --data <existing JSON file> [--port <0 or 1024-65535>] [--device-profiles <absolute local JSON file>]',
  '       xpotato-hub.exe init --data <absolute new JSON file>',
  '       xpotato-hub.exe intake capture PRIVATE_DIR COMMAND_ID | get PRIVATE_DIR CANDIDATE_ID | list PRIVATE_DIR [AFTER_ID]',
].join('\n');

function parse(args) {
  const options = new Map();
  for (let index = 0; index < args.length; index += 2) {
    const [flag, value] = [args[index], args[index + 1]];
    if (!['--data', '--port', '--device-profiles'].includes(flag) || options.has(flag) || !value || value.startsWith('--')) return;
    options.set(flag, value);
  }
  const port = options.get('--port') ?? '4317';
  if (options.has('--data') && /^\d{1,5}$/.test(port) && (+port === 0 || (+port >= 1024 && +port <= 65535))) {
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
  const options = mcp || init || intake ? undefined : parse(args);
  if (!mcp && !init && !intake && !options) return fail(usage);
  if (!isSea()) return fail('Run the built Windows executable.');
  if (init) return initialize(args.slice(1));

  const shutdown = new AbortController();
  const stop = () => shutdown.abort();
  const signals = mcp || intake ? [] : ['SIGINT', 'SIGTERM', 'SIGBREAK'];
  for (const signal of signals) process.on(signal, stop);
  let work;
  let error = 'Could not unpack or load the embedded application.';
  try {
    work = mkdtempSync(join(tmpdir(), 'hub-sea-run-'));
    // The build supplies these keys from its fixed source allowlist.
    const names = intake ? [
      'apps/local-hub/intake-cli.mjs',
      'apps/local-hub/intake-core.mjs',
      'apps/local-hub/intake-store.mjs',
    ] : getAssetKeys();
    for (const name of names) {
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

    const { createServer, loadLocalReviewOptions } = fromApp('./server.mjs');
    const { loadData } = fromApp('./storage/store.mjs');

    error = 'The --data file must exist and contain valid Hub data.';
    const dataPath = realpathSync(options.data);
    if (!statSync(dataPath).isFile()) throw new Error();
    await loadData(dataPath);
    if (shutdown.signal.aborted) return;

    error = 'Could not configure local review. Check HUB_LOCAL_REVIEW_REPOSITORY.';
    const reviewOptions = await loadLocalReviewOptions();
    if (shutdown.signal.aborted) return;

    error = 'Could not serve the application on the requested loopback port.';
    const server = createServer(dataPath, {
      ...reviewOptions, runnerSnapshotPath: process.env.HUB_RUNNER_PILOT_SNAPSHOT,
      runnerScheduleDbPath: process.env.HUB_RUNNER_SCHEDULE_DB,
      deviceProfilesPath: options.deviceProfilesPath,
    });
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.once('close', resolve);
      server.listen({ host: '127.0.0.1', port: options.port, signal: shutdown.signal }, () => {
        console.log(`Xpotato Hub: http://127.0.0.1:${server.address().port}/project/`);
      });
    });
  } catch {
    fail(error);
  } finally {
    try {
      if (work) rmSync(work, { recursive: true, force: true });
    } catch {
      fail('Could not remove the temporary application files.');
    } finally {
      for (const signal of signals) process.off(signal, stop);
    }
  }
}

main(process.argv.slice(2));
