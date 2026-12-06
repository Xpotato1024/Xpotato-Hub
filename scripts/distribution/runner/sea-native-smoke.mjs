import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { createHash, X509Certificate } from 'node:crypto';
import { once } from 'node:events';
import { lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { sumBrief } from '../../../apps/local-runner/protocol.mjs';
import { openHub } from '../../../apps/local-runner/storage.mjs';
import { createRunnerServer } from '../../../apps/local-runner/transport.mjs';

const runFile = promisify(execFile);
const arithmeticBrief = sumBrief('17, 25');

function certificate(openssl, env) {
  const pem = execFileSync(openssl, ['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:P-256',
    '-noenc', '-days', '1', '-subj', '/CN=runner-sea-fixture',
    '-addext', 'subjectAltName=IP:127.0.0.1', '-keyout', '-', '-out', '-'],
  { env, encoding: 'utf8', timeout: 15000, stdio: ['ignore', 'pipe', 'pipe'] });
  return {
    key: pem.match(/-----BEGIN PRIVATE KEY-----[\s\S]+?-----END PRIVATE KEY-----/u)[0],
    cert: pem.match(/-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----/u)[0],
  };
}

function checkoutSnapshot(root) {
  return readdirSync(root, { recursive: true }).sort().map(name => {
    const path = join(root, name);
    const stat = lstatSync(path, { bigint: true });
    if (stat.isDirectory()) return [name, stat.mtimeNs];
    assert.ok(stat.isFile(), 'Expected a regular synthetic Git fixture file');
    return [name, stat.mtimeNs, createHash('sha256').update(readFileSync(path)).digest('hex')];
  });
}

function buildWorkerStub(dir, env) {
  const stub = join(dir, 'codex-fixture.exe');
  const main = join(dir, 'codex-fixture.cjs');
  const config = join(dir, 'codex-fixture.json');
  writeFileSync(main, `const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
assert.equal(process.env.PATH ?? '', '');
assert.equal(process.argv[2], '-a');
assert.deepEqual(process.argv.slice(-2), ['--json', '-']);
assert.ok(readFileSync(0, 'utf8').endsWith(${JSON.stringify(`\n${arithmeticBrief}\n`)}));
console.log(JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: '42' } }));
`);
  writeFileSync(config, JSON.stringify({ main, output: stub, execArgvExtension: 'none' }));
  execFileSync(process.execPath, ['--build-sea', config], { cwd: dir, env, timeout: 30000, stdio: 'inherit' });
  return stub;
}

async function smoke(dir, runner, gitExe, openssl) {
  // Pass only the environment needed by the native fixtures and launcher.
  const env = { SystemRoot: process.env.SystemRoot, PATH: '', TEMP: dir, TMP: dir };
  const gitEnv = {
    ...env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_ATTR_NOSYSTEM: '1', GIT_ALLOW_PROTOCOL: '', GIT_TERMINAL_PROMPT: '0',
  };
  const git = (...args) => execFileSync(gitExe, args, {
    cwd: dir, env: gitEnv, encoding: 'utf8', timeout: 15000, stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
  const repo = join(dir, 'fixture-repo');
  const linked = join(dir, 'fixture-linked');
  git('init', '--template=', repo);
  writeFileSync(join(repo, 'fixture.txt'), 'synthetic fixture\n');
  git('-C', repo, 'add', 'fixture.txt');
  git('-C', repo, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid',
    '-c', 'commit.gpgSign=false', 'commit', '-m', 'fixture');
  git('-C', repo, 'worktree', 'add', '--detach', linked, 'HEAD');
  const headSha = git('-C', linked, 'rev-parse', 'HEAD');
  const snapshot = () => [checkoutSnapshot(repo), checkoutSnapshot(linked)];
  const before = snapshot();

  const tls = certificate(openssl, env);
  const client = certificate(openssl, env);
  const fixtureFile = (name, data) => {
    const path = join(dir, name);
    writeFileSync(path, data, { flag: 'wx' });
    return path;
  };
  const caFile = fixtureFile('ca.pem', tls.cert);
  const certFile = fixtureFile('runner.pem', client.cert);
  const keyFile = fixtureFile('runner-key.pem', client.key);
  const [codexHome, workspaceRoot, stateDir] = ['codex-home', 'workspace', 'runner-state'].map(name => {
    const path = join(dir, name);
    mkdirSync(path);
    return path;
  });
  const executable = buildWorkerStub(dir, env);
  const hub = openHub(join(dir, 'hub.sqlite'));
  let server;
  try {
    server = createRunnerServer(hub, tls);
    await once(server.listen(0, '127.0.0.1'), 'listening');
    const configPath = fixtureFile('runner.json', JSON.stringify({
      url: `https://127.0.0.1:${server.address().port}`,
      caFile, certFile, keyFile, executable, codexHome, workspaceRoot, stateDir,
      gitPreflight: { executable: gitExe, checkouts: {
        fixture: { worktree: realpathSync.native(linked), commonGitDir: realpathSync.native(join(repo, '.git')) },
      } },
    }));
    const invoke = async (command, input) => {
      // Run asynchronously so the real loopback HTTPS server can serve the child.
      const child = runFile(runner, [configPath, command], { cwd: dir, env, timeout: 25000 });
      child.child.stdin.end(input);
      const { stdout } = await child;
      return JSON.parse(stdout);
    };
    const runnerId = 'sea-fixture';
    const fingerprint = new X509Certificate(client.cert).fingerprint256;
    assert.equal((await invoke('join', hub.invite(runnerId).token)).state, 'pending');
    hub.approve(runnerId, fingerprint);
    hub.approveGit(runnerId, fingerprint, 'fixture');

    const runAssignment = async (workId, result) => {
      assert.deepEqual(await invoke('run'), { state: 'returned', workId, result });
      const recorded = hub.inspect().tasks.find(task => task.workId === workId);
      assert.ok(Number.isSafeInteger(recorded.startedAt), `Missing start receipt for ${workId}`);
      assert.deepEqual(recorded.result, result);
    };
    hub.dispatchGit(runnerId, 'linked-proof', 'fixture', headSha);
    await runAssignment('linked-proof', { status: 'matched', headSha, dirty: false });
    assert.deepEqual(snapshot(), before, 'Git preflight changed the fixture worktrees or Git metadata');
    assert.deepEqual(readdirSync(workspaceRoot), [], 'Git preflight created a Codex job');
    console.log(`Linked worktree read-only result recorded by Hub at ${headSha}.`);

    hub.dispatch(runnerId, 'sum-proof', arithmeticBrief);
    await runAssignment('sum-proof', { status: 'completed', answer: 42 });
    assert.equal(readdirSync(workspaceRoot).length, 1, 'Expected one isolated arithmetic job');
    console.log('Arithmetic result 42 recorded by Hub using the synthetic Codex executable.');
    assert.deepEqual(readdirSync(dir).filter(name => name.startsWith('runner-sea-run-')), [],
      'Runner left extracted SEA sources behind');
  } finally {
    try {
      if (server?.listening) await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    } finally {
      hub.close();
    }
  }
}

const [runner, gitExe, openssl, scratch, ...extra] = process.argv.slice(2);
assert.equal(process.platform, 'win32');
assert.equal(process.versions.node.split('.')[0], '26');
assert.ok(!extra.length && [runner, gitExe, openssl, scratch].every(path => path && isAbsolute(path)),
  'Usage: node sea-native-smoke.mjs <Runner exe> <native Git exe> <OpenSSL exe> <disposable scratch directory>');
const root = realpathSync.native(scratch);
const repoRoot = realpathSync.native(fileURLToPath(new URL('../../../', import.meta.url)));
const fromRepo = relative(repoRoot, root);
assert.ok(fromRepo === '..' || fromRepo.startsWith(`..${sep}`) || isAbsolute(fromRepo),
  'Scratch directory must be outside the repository');
assert.ok(lstatSync(root).isDirectory() && dirname(root) !== root, 'Expected a disposable scratch directory');
const dir = mkdtempSync(join(root, 'runner-sea-smoke-'));
try {
  await smoke(dir, runner, gitExe, openssl);
} finally {
  assert.equal(realpathSync.native(dir), dir, 'Smoke directory identity changed');
  assert.equal(dirname(dir), root);
  rmSync(dir, { recursive: true });
}
