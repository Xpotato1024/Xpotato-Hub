import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { lstatSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { isBuiltin } from 'node:module';
import { dirname, isAbsolute, join, posix, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import vm from 'node:vm';

const repository = fileURLToPath(new URL('../../../../', import.meta.url));
const hubDefinition = 'scripts/distribution/build.mjs';
const runnerDefinition = 'scripts/distribution/runner/assets.mjs';
const browserDefinition = 'project-overview/browser-assets.mjs';
const definitions = [hubDefinition, runnerDefinition, browserDefinition];
const runnerEntry = 'apps/local-runner/cli.mjs';
const runnerProviderPaths = new Set([
  'apps/codex-auth-preview/provider-registered-launch.mjs',
  'apps/codex-auth-preview/provider-setup-coordinator.mjs',
]);
const hubEntry = 'hub-entry.mjs';
const hubEntries = [hubEntry, 'hub-activation.mjs'];
const hubEntrySources = hubEntries.map(path => 'scripts/distribution/windows/msix-payload/' + path);
const hubServer = 'apps/local-hub/server.mjs';
const hubStorage = 'apps/local-hub/storage/store.mjs';
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');

function git(repo, args, input) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^GIT_/iu.test(name)));
  const result = spawnSync('git', ['--no-replace-objects', '--no-optional-locks', ...args], {
    cwd: repo, env, input, maxBuffer: 32 * 1024 * 1024, windowsHide: true,
  });
  if (result.status !== 0) throw new Error(`GIT_READ_FAILED: ${args[0]}`);
  return result.stdout;
}

function checkedPath(name) {
  if (!/^[a-zA-Z0-9_-]+(?:\.[a-zA-Z0-9_-]+)*(?:\/[a-zA-Z0-9_-]+(?:\.[a-zA-Z0-9_-]+)*)*$/u.test(name) ||
      name.split('/').some(part => /^(?:aux|con|nul|prn|com[1-9]|lpt[1-9])(?:\.|$)/iu.test(part))) {
    throw new Error('INVALID_PAYLOAD_PATH');
  }
  return name;
}

export function readSnapshot(repo, revision, paths, checkWorktree) {
  if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u.test(revision) ||
      git(repo, ['cat-file', '-t', revision]).toString().trim() !== 'commit') {
    throw new Error('FULL_COMMIT_REQUIRED');
  }
  paths.forEach(checkedPath);
  const rows = git(repo, ['ls-tree', '-rz', revision, '--', ...paths]).toString().split('\0');
  const entries = new Map(rows.filter(Boolean).map(row => {
    const [, mode, id, path] = /^(100(?:644|755)) blob ([a-f0-9]+)\t(.+)$/u.exec(row) ?? [];
    return [path, { mode, id }];
  }));
  for (const path of paths) {
    if (!entries.has(path)) throw new Error(`MISSING_OR_UNTRACKED_PAYLOAD_PATH: ${path}`);
  }
  if (checkWorktree) {
    const index = new Set(git(repo, ['ls-files', '--stage', '-z', '--', ...paths]).toString().split('\0'));
    for (const path of paths) {
      const { mode, id } = entries.get(path);
      if (!index.has(`${mode} ${id} 0\t${path}`)) throw new Error(`INDEX_PAYLOAD_MISMATCH: ${path}`);
    }
  }
  const objects = git(repo, ['cat-file', '--batch'], paths.map(path => entries.get(path).id).join('\n') + '\n');
  let offset = 0;
  return new Map(paths.map(path => {
    const end = objects.indexOf(10, offset);
    const match = /^([a-f0-9]+) blob (\d+)$/u.exec(objects.toString('ascii', offset, end));
    const size = Number(match?.[2]);
    const next = end + 1 + size;
    if (end < offset || match?.[1] !== entries.get(path).id || objects[next] !== 10) {
      throw new Error(`INVALID_GIT_BLOB: ${path}`);
    }
    const bytes = objects.subarray(end + 1, next);
    offset = next + 1;
    if (checkWorktree) verifyWorktreeFile(repo, path, bytes);
    return [path, bytes];
  }));
}

export function verifyWorktreeFile(repo, path, bytes) {
  const local = join(repo, checkedPath(path));
  if (!lstatSync(local, { throwIfNoEntry: false })?.isFile() ||
      realpathSync.native(local) !== local || !readFileSync(local).equals(bytes)) {
    throw new Error(`WORKTREE_PAYLOAD_MISMATCH: ${path}`);
  }
}

async function assetDefinitions(sources) {
  const modules = new Map(definitions.map(path => [
    path, new vm.SourceTextModule(sources.get(path).toString(), {
      identifier: path,
      initializeImportMeta(meta) { meta.url = new URL('../../../../' + path, import.meta.url).href; },
    }),
  ]));
  for (const definition of [hubDefinition, runnerDefinition]) {
    const module = modules.get(definition);
    await module.link(async (specifier, { identifier }) => {
      if (identifier === hubDefinition && specifier === '../../project-overview/browser-assets.mjs') {
        return modules.get(browserDefinition);
      }
      if (!specifier.startsWith('node:') || !isBuiltin(specifier)) throw new Error('UNEXPECTED_BUILD_DEFINITION_IMPORT');
      const exports = await import(specifier);
      return new vm.SyntheticModule(Object.keys(exports), function () {
        for (const name of Object.keys(exports)) this.setExport(name, exports[name]);
      });
    });
    await module.evaluate();
  }
  return [modules.get(hubDefinition).namespace.hubAssets, modules.get(runnerDefinition).namespace.runnerAssets];
}

export function payloadPaths(hub, runner) {
  const paths = new Set([...hub, ...runner.map(name => 'apps/' + name), 'LICENSE', 'NOTICE',
    'THIRD_PARTY_NOTICES.md', 'third_party/dads/LICENSE', 'third_party/dads/SOURCE.json']);
  const folded = new Set();
  for (const path of paths) {
    checkedPath(path);
    const runnerProvider = runnerProviderPaths.has(path) && !hub.includes(path);
    if ((!runnerProvider && !/^(?:apps\/(?:local-hub|local-runner|review-acceptance-fixture)\/|packages\/hub-contracts\/|public\/|project-overview\/|third_party\/dads\/|LICENSE$|NOTICE$|THIRD_PARTY_NOTICES\.md$)/u.test(path)) ||
        folded.has(path.toLowerCase())) throw new Error(`UNEXPECTED_PAYLOAD_PATH: ${path}`);
    folded.add(path.toLowerCase());
  }
  for (const entry of [hubServer, hubStorage, runnerEntry]) {
    if (!paths.has(entry)) throw new Error(`MISSING_RUNTIME_ENTRY: ${entry}`);
  }
  return [...paths].sort();
}

export function verifyStaticImports(files) {
  for (const [path, bytes] of files) {
    if (!path.endsWith('.mjs')) continue;
    const module = new vm.SourceTextModule(bytes.toString(), { identifier: path });
    for (const { specifier } of module.moduleRequests) {
      if (isBuiltin(specifier)) continue;
      // The Hub serves these imports from its explicit /project/ browser routes.
      if (path === 'public/management.mjs' && specifier.startsWith('/project/') &&
          files.has('project-overview/' + specifier.slice('/project/'.length))) continue;
      const target = posix.normalize(posix.join(posix.dirname(path), specifier));
      if (!/^\.\.?\//u.test(specifier) || !files.has(target)) {
        throw new Error(`MISSING_STATIC_IMPORT: ${path} -> ${specifier}`);
      }
    }
  }
}

export async function composePayload(repo, revision, checkWorktree) {
  if (!vm.SourceTextModule) throw new Error('Use Node.js with --experimental-vm-modules.');
  const sources = readSnapshot(repo, revision, definitions, checkWorktree);
  const [hub, runner] = await assetDefinitions(sources);
  const files = readSnapshot(repo, revision, payloadPaths(hub, runner), checkWorktree);
  const entrySources = checkWorktree ? readSnapshot(repo, revision, hubEntrySources, true) : null;
  for (const [index, path] of hubEntries.entries()) {
    files.set(path, entrySources ? entrySources.get(hubEntrySources[index]) : readFileSync(new URL(path, import.meta.url)));
  }
  verifyStaticImports(new Map([...hub, ...hubEntries].map(path => [path, files.get(path)])));
  verifyStaticImports(new Map(runner.map(name => ['apps/' + name, files.get('apps/' + name)])));
  return files;
}

export function createManifest(revision, files) {
  return {
    schemaVersion: 1,
    revision,
    executable: 'bin/node.exe',
    entrypoints: { hub: hubEntry, runner: runnerEntry },
    files: Object.fromEntries([...files].sort(([a], [b]) => a < b ? -1 : 1)
      .map(([path, bytes]) => [path, sha256(bytes)])),
  };
}

function verifyPin(bytes, pin, label) {
  if (!/^[a-f0-9]{64}$/u.test(pin ?? '')) throw new Error(`SHA256_PIN_REQUIRED: ${label}`);
  if (sha256(bytes) !== pin) throw new Error(`SHA256_MISMATCH: ${label}`);
}

export function verifyNodeExecutable(bytes, pin) {
  verifyPin(bytes, pin, 'node.exe');
  const pe = bytes.length >= 64 ? bytes.readUInt32LE(60) : 0;
  if (bytes.toString('ascii', 0, 2) !== 'MZ' || pe < 64 || pe + 26 > bytes.length ||
      bytes.readUInt32LE(pe) !== 0x4550 || bytes.readUInt16LE(pe + 4) !== 0x8664 ||
      (bytes.readUInt16LE(pe + 22) & 0x2002) !== 2 || bytes.readUInt16LE(pe + 24) !== 0x20b) {
    throw new Error('X64_PE_REQUIRED: node.exe');
  }
}

function stage(repo, output, files) {
  if (!isAbsolute(output ?? '')) throw new Error('ABSOLUTE_FIXTURE_PATH_REQUIRED');
  const parent = realpathSync.native(dirname(output));
  if (parent !== dirname(output)) throw new Error('CANONICAL_FIXTURE_PARENT_REQUIRED');
  const root = join(parent, checkedPath(relative(parent, output)));
  const fromRepo = relative(repo, root);
  if (!isAbsolute(fromRepo) && fromRepo !== '..' && !fromRepo.startsWith('..' + sep)) {
    throw new Error('FIXTURE_MUST_BE_OUTSIDE_CHECKOUT');
  }
  mkdirSync(root);
  try {
    for (const [path, bytes] of files) {
      const target = join(root, path);
      mkdirSync(dirname(target), { recursive: true });
      writeFileSync(target, bytes, { flag: 'wx' });
    }
  } catch (error) {
    rmSync(root, { recursive: true });
    throw error;
  }
}

async function main() {
  const { values } = parseArgs({
    options: {
      revision: { type: 'string' }, inspect: { type: 'boolean' },
      'unsigned-fixture-dir': { type: 'string' },
      node: { type: 'string' }, 'node-sha256': { type: 'string' },
      'node-license': { type: 'string' }, 'node-license-sha256': { type: 'string' },
    },
  });
  if (Boolean(values.inspect) === Boolean(values['unsigned-fixture-dir']) ||
      (values.inspect && Object.keys(values).some(key => key.startsWith('node')))) {
    throw new Error('Choose --inspect or --unsigned-fixture-dir.');
  }
  const repo = realpathSync.native(repository);
  const files = await composePayload(repo, values.revision, !values.inspect);
  if (!values.inspect) {
    if (!isAbsolute(values.node ?? '') || !isAbsolute(values['node-license'] ?? '')) {
      throw new Error('ABSOLUTE_NODE_AND_LICENSE_PATHS_REQUIRED');
    }
    const node = readFileSync(values.node);
    const license = readFileSync(values['node-license']);
    verifyNodeExecutable(node, values['node-sha256']);
    verifyPin(license, values['node-license-sha256'], 'Node LICENSE');
    files.set('bin/node.exe', node);
    files.set('licenses/Node-LICENSE.txt', license);
  }
  const manifest = JSON.stringify(createManifest(values.revision, files), null, 2) + '\n';
  if (values.inspect) {
    process.stdout.write(manifest);
  } else {
    files.set('payload-manifest.json', Buffer.from(manifest));
    stage(repo, values['unsigned-fixture-dir'], files);
    console.log('Created unsigned runtime layout fixture.');
  }
}

if (import.meta.main) {
  try {
    await main();
  } catch (error) {
    console.error(error.code || !(error instanceof Error) ? 'Payload build failed. Check inputs and fixture permissions.' : error.message);
    process.exitCode = 1;
  }
}
