'use strict';
const { createRequire } = require('node:module');
const { getAsset, getAssetKeys, isSea } = require('node:sea');
const { closeSync, fstatSync, lstatSync, mkdirSync, mkdtempSync, openSync, readSync, realpathSync, rmSync, statSync, writeFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { dirname, join, normalize, parse: parsePath } = require('node:path');
const { compileFunction } = require('node:vm');

const serviceProofAsset = 'windows/hub-service-proof.cjs';
const serviceDigestAsset = 'windows/VerifyHubService.sha256';

const usage = [
  'Usage: xpotato-hub.exe --data <existing JSON file> [--port <0 or 1024-65535>] [--device-profiles <absolute local JSON file>]',
  '       xpotato-hub.exe init --data <absolute new JSON file>',
  '       xpotato-hub.exe recover-snapshot --from <absolute local backup path>',
  '       xpotato-hub.exe inspect-backup WORKSPACE_ID',
  '       xpotato-hub.exe list-ci-repair-candidates <database-path> [limit (1-100)]',
  '       xpotato-hub.exe intake capture PRIVATE_DIR COMMAND_ID | get PRIVATE_DIR CANDIDATE_ID | list PRIVATE_DIR [AFTER_ID] | prepare PRIVATE_DIR CANDIDATE_ID EXPECTED_VERSION | formalize PRIVATE_DIR CANDIDATE_ID EXPECTED_VERSION',
].join('\n');

function parse(args) {
  const options = new Map();
  for (let index = 0; index < args.length;) {
    const flag = args[index++];
    if (flag === '--stop-on-stdin-close') {
      if (options.has(flag)) return;
      options.set(flag, true);
      continue;
    }
    const value = args[index++];
    if (!['--data', '--port', '--device-profiles'].includes(flag) || options.has(flag) || !value || value.startsWith('--')) return;
    options.set(flag, value);
  }
  const port = options.get('--port') ?? '4317';
  if (options.has('--data') && /^\d{1,5}$/.test(port) && (+port === 0 || (+port >= 1024 && +port <= 65535))) {
    return { data: options.get('--data'), port: Number(port), deviceProfilesPath: options.get('--device-profiles'),
      stopOnStdinClose: options.has('--stop-on-stdin-close') };
  }
}

function fail(message) {
  console.error(message);
  process.exitCode = 1;
}

function blankData(now = new Date().toISOString()) {
  return {
    schemaVersion: 1,
    revision: 1,
    seededAt: now,
    updatedAt: now,
    sourceNote: '',
    sourceThread: null,
    tasks: [],
    history: [],
  };
}

function initialize(args) {
  const [flag, dataPath] = args;
  if (args.length !== 2 || flag !== '--data' || !dataPath) return fail(usage);

  // Windows also treats a single leading slash as absolute, relative to the current drive.
  const { root, base } = parsePath(dataPath);
  if (root.length <= 1 || !base || /^[\\/]{2}\.[\\/]/.test(root) || dataPath.slice(root.length).includes(':')) {
    return fail(usage);
  }

  try {
    writeFileSync(dataPath, JSON.stringify(blankData(), null, 2) + '\n', { encoding: 'utf8', flag: 'wx' });
  } catch {
    fail('Could not initialize Hub data. The --data path must name a new file in an existing directory.');
  }
}

function recoverSnapshot(args) {
  const [flag, source] = args;
  if (args.length !== 2 || flag !== '--from' || !/^[a-z]:[\\/]/i.test(source) ||
      source.slice(2).includes(':') ||
      /[\\/](?:con|prn|aux|nul|conin\$|conout\$|com[1-9¹²³]|lpt[1-9¹²³]) *(?:[.\\/]|$)/i.test(source)) return fail(usage);

  const limit = 16 * 1024 * 1024;
  let output;
  try {
    const before = lstatSync(source, { bigint: true });
    if (!before.isFile() ||
        realpathSync.native(source).toLowerCase() !== normalize(source).toLowerCase()) throw new Error();
    const fd = openSync(source, 'r');
    let snapshot;
    try {
      const opened = fstatSync(fd, { bigint: true });
      if (!opened.isFile() || opened.dev !== before.dev || opened.ino !== before.ino || opened.size > limit) throw new Error();
      const bytes = Buffer.alloc(Number(opened.size) + 1);
      let length = 0;
      while (length < bytes.length) {
        const count = readSync(fd, bytes, length, bytes.length - length, null);
        if (!count) break;
        length += count;
      }
      const after = fstatSync(fd, { bigint: true });
      if (BigInt(length) !== opened.size || after.size !== opened.size ||
          after.mtimeNs !== opened.mtimeNs || after.ctimeNs !== opened.ctimeNs) throw new Error();
      snapshot = JSON.parse(new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes.subarray(0, length)));
    } finally {
      closeSync(fd);
    }

    if (snapshot?.schemaVersion !== 1 || !Number.isSafeInteger(snapshot.revision) || snapshot.revision < 1 ||
        !Array.isArray(snapshot.history) || !Array.isArray(snapshot.tasks) ||
        snapshot.tasks.length < 1 || snapshot.tasks.length > 1000) throw new Error();
    const data = blankData();
    const ids = new Set();
    const text = value => typeof value === 'string' && value.length <= 2000 && value.trim() !== '';
    for (const task of snapshot.tasks) {
      const { id, title, project } = task ?? {};
      if (typeof id !== 'string' || !/^[a-z0-9][a-z0-9-]{1,79}$/.test(id) ||
          !text(title) || ids.has(id)) throw new Error();
      ids.add(id);
      data.tasks.push({
        id, title, project: text(project) ? project : '未分類',
        status: '未確認', nextAction: '復旧内容を確認する', owner: '未割当',
        deadline: null, updatedAt: data.updatedAt, verifiedAt: null,
        sourceUrl: null, progressThread: null, progressRef: null, notes: '', completionNote: '',
      });
    }
    output = JSON.stringify(data) + '\n';
  } catch {
    return fail('Could not recover a safe task snapshot.');
  }
  process.stdout.write(output);
}

function loadServiceProof() {
  if (process.platform !== 'win32') return undefined;
  try {
    // 証明コードは展開先を経由せず、SEA の組み込み require で評価する。
    const embedded = { exports: {} };
    const evaluate = compileFunction(getAsset(serviceProofAsset, 'utf8'), ['require', 'module'],
      { filename: serviceProofAsset });
    evaluate(require, embedded);
    return embedded.exports.createHubServiceProof();
  } catch {
    return undefined;
  }
}

function serviceProofIsCurrent(proof) {
  try {
    return proof?.current() === true;
  } catch {
    return false;
  }
}

async function main(args) {
  if (args.length === 1 && ['--help', '-h'].includes(args[0])) return console.log(usage);
  const mcp = args[0] === 'mcp';
  const init = args[0] === 'init';
  const intake = args[0] === 'intake';
  const recover = args[0] === 'recover-snapshot';
  const inspectBackup = args[0] === 'inspect-backup';
  const listCiRepairs = args[0] === 'list-ci-repair-candidates';
  const subcommand = mcp || init || intake || recover || inspectBackup || listCiRepairs;
  const options = subcommand ? undefined : parse(args);
  if (!subcommand && !options) return fail(usage);
  if (!isSea()) return fail('Run the built Windows executable.');
  if (init) return initialize(args.slice(1));
  if (recover) return recoverSnapshot(args.slice(1));

  const shutdown = new AbortController();
  const stop = () => shutdown.abort();
  const signals = subcommand ? [] : ['SIGINT', 'SIGTERM', 'SIGBREAK'];
  for (const signal of signals) process.on(signal, stop);
  if (options?.stopOnStdinClose) {
    process.stdin.once('end', stop);
    process.stdin.once('close', stop);
    process.stdin.once('error', stop);
    process.stdin.resume();
  }
  let work;
  let error = 'Could not unpack or load the embedded application.';
  try {
    work = mkdtempSync(join(tmpdir(), 'hub-sea-run-'));
    // The build supplies these keys from its fixed source allowlist.
    const names = intake ? [
      'apps/local-hub/intake-cli.mjs',
      'apps/local-hub/intake-core.mjs',
      'apps/local-hub/intake-store.mjs',
      ...(args[1] === 'formalize' ? [
        'apps/local-hub/intake-owner.mjs',
        'apps/local-hub/domain/intake-formalize-plan.mjs',
        'apps/local-hub/domain/workflow.mjs',
        'apps/local-hub/storage/store.mjs',
        'project-overview/domain/history.mjs',
        'public/model.mjs',
      ] : []),
    ] : inspectBackup ? [
      'packages/hub-backup/inspect-cli.mjs',
      'packages/hub-backup/index.mjs',
    ] : listCiRepairs ? [
      'apps/local-hub/ci-repair-candidates-cli.mjs',
      'apps/local-hub/ci-repair-candidates-db.mjs',
    ] : getAssetKeys();
    for (const name of names) {
      if (name === serviceProofAsset || name === serviceDigestAsset) continue;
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
    if (inspectBackup) {
      const entry = join(work, 'packages/hub-backup/inspect-cli.mjs');
      const { runInspectBackup } = createRequire(entry)(entry);
      process.exitCode = await runInspectBackup(args.slice(1), { command: 'xpotato-hub.exe inspect-backup' });
      return;
    }
    if (listCiRepairs) {
      const entry = join(work, 'apps/local-hub/ci-repair-candidates-cli.mjs');
      const { runCiRepairCandidates } = createRequire(entry)(entry);
      process.exitCode = runCiRepairCandidates(args.slice(1), { command: 'xpotato-hub.exe list-ci-repair-candidates' });
      return;
    }

    const fromApp = createRequire(join(work, 'apps/local-hub/server.mjs'));
    if (mcp) {
      const { launchHeadlessMcp } = fromApp('./mcp/stdio-readonly.mjs');
      error = 'Read-only MCP stdio transport failed.';
      await launchHeadlessMcp(args.slice(1));
      return;
    }

    const { loadLocalReviewOptions, loadProjectVisibilityOptions } = fromApp('./server.mjs');
    const { startLocalHubRuntime } = fromApp('./local-runtime.mjs');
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
    const runtime = await startLocalHubRuntime({ dataPath, port: options.port, signal: shutdown.signal,
      viewerOptions: { ...reviewOptions, ...loadProjectVisibilityOptions(), runnerSnapshotPath: process.env.HUB_RUNNER_PILOT_SNAPSHOT,
        runnerScheduleDbPath: process.env.HUB_RUNNER_SCHEDULE_DB, deviceProfilesPath: options.deviceProfilesPath } });
    if (runtime) {
      if (options.stopOnStdinClose && serviceProofIsCurrent(loadServiceProof())) {
        console.log('Xpotato Hub service: verified');
      }
      console.log(`Xpotato Hub: http://127.0.0.1:${runtime.viewer.address().port}/project/`);
      await runtime.closed;
    }
  } catch {
    fail(error);
  } finally {
    try {
      if (work) rmSync(work, { recursive: true, force: true });
    } catch {
      fail('Could not remove the temporary application files.');
    } finally {
      for (const signal of signals) process.off(signal, stop);
      if (options?.stopOnStdinClose) {
        process.stdin.off('end', stop);
        process.stdin.off('close', stop);
        process.stdin.off('error', stop);
        process.stdin.pause();
      }
    }
  }
}

main(process.argv.slice(2));
