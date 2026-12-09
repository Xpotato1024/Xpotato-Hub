import assert from 'node:assert/strict';
import { execFile, execFileSync, spawn } from 'node:child_process';
import { createHash, X509Certificate } from 'node:crypto';
import { once } from 'node:events';
import { createReadStream, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join } from 'node:path';
import { createInterface } from 'node:readline';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual, promisify } from 'node:util';
import test from 'node:test';
import { initReviewIntake } from '../../apps/local-hub/review-intake.mjs';
import { CORRECTION_PROFILE } from '../../apps/local-runner/git-contract.mjs';
import { sumBrief } from '../../apps/local-runner/protocol.mjs';
import { inspectProviderOwnerBindingPolicyFixture } from '../../apps/local-runner/provider-grant-directory-policy.mjs';
import { probeProviderOwnerBindingFixture, readWindowsInstallProfile } from '../../apps/local-runner/provider-grant-directory-reader.mjs';
import { parseProviderOwnerBinding } from '../../apps/local-runner/provider-owner-binding.mjs';
import { openHub } from '../../apps/local-runner/storage.mjs';
import { runnerRequest } from '../../apps/local-runner/transport.mjs';
import { hubAssets } from './build.mjs';
import { certificate, fixtureEnvironment } from './runner/runner-fixture.mjs';

const runFile = promisify(execFile);
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const runnerExe = process.env.RUNNER_SEA_TEST_EXE;
const gitExe = process.env.HUB_GIT_TEST_EXE;
const openssl = process.env.HUB_OPENSSL_TEST_EXE;
const before = 'text with a tpy o\n';
const after = 'text with a typo\n';
const taskId = 'review-fixture';
const repository = 'fixture-owner/fixture-repo';
const runner = 'correction-fixture';
const repoId = 'fixture';
const operatorKey = 'a'.repeat(64);
const claim = { correctionProfile: CORRECTION_PROFILE };
const githubFixture = {
  HUB_GITHUB_LIVE_REVIEW_ENABLED: '1', HUB_GITHUB_CANARY_ENABLED: '1', HUB_GITHUB_INSTALLATION_ID: '10',
  HUB_GITHUB_OWNER_ID: '30', HUB_GITHUB_REPOSITORY_ID: '20', HUB_GITHUB_TOKEN_INSTALLATION_ID: '10',
};

function buildSea(dir, env, name, main, assets) {
  const output = join(dir, name);
  const config = join(dir, name + '.json');
  writeFileSync(config, JSON.stringify({ main, output, assets, execArgvExtension: 'none' }));
  execFileSync(process.execPath, ['--build-sea', config], { cwd: dir, env, timeout: 30_000 });
  return output;
}

function start(t, exe, args, dir, env) {
  const child = spawn(exe, args, { cwd: dir, env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
  const closed = once(child, 'close');
  closed.catch(() => {});
  const stop = async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill();
    await closed;
  };
  t.after(stop);
  const read = createInterface({ input: child.stdout });
  const queue = [];
  let stderr = '';
  child.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk; });
  read.on('line', line => queue.push(line));
  const wait = async pattern => {
    const timer = AbortSignal.timeout(25_000);
    while (!timer.aborted) {
      while (queue.length) {
        const line = queue.shift();
        const match = pattern.exec(line);
        if (match) return match;
      }
      if (child.exitCode !== null || child.signalCode !== null) break;
      await new Promise(resolve => setTimeout(resolve, 30));
    }
    assert.fail(`Did not receive ${pattern}: ${stderr}`);
  };
  return { stop, wait };
}

async function until(check, message) {
  const timeout = AbortSignal.timeout(15_000);
  while (!timeout.aborted) {
    const value = check();
    if (value) return value;
    await delay(50);
  }
  assert.fail(message);
}

function createFixtureHub(dir, env, observationPath, queuePath) {
  const reader = 'project-overview/server.mjs';
  const paths = Object.fromEntries(hubAssets.map(path =>
    [path, fileURLToPath(new URL('../../' + path, import.meta.url))]));
  const fixtureReader = join(dir, 'fixture-review-reader.mjs');
  // This substitution exists only in this test-built executable. It feeds
  // synthetic responses into the same GitHub adapter and checks its fixed origin.
  writeFileSync(fixtureReader, `
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { createGitHubReviewReader as create } from './real-review-server.mjs';
export * from './real-review-server.mjs';
export function createGitHubReviewReader(env, unused, clock, slug, visibility, intake) {
  return create(env, async url => {
    assert.equal(url.origin, 'https://api.github.com');
    const { baseSha, headSha, unavailableAfterResult } =
      JSON.parse(readFileSync(${JSON.stringify(observationPath)}, 'utf8'));
    if (unavailableAfterResult) {
      const db = new DatabaseSync(${JSON.stringify(queuePath)}, { readOnly: true });
      try {
        if (db.prepare('SELECT 1 FROM tasks WHERE result IS NOT NULL LIMIT 1').get()) {
          return new Response(null, { status: 503 });
        }
      } finally {
        db.close();
      }
    }
    const repo = { id: 20, owner: { id: 30, login: 'fixture-owner' }, name: 'fixture-repo' };
    switch (url.pathname.split('/').at(-1)) {
      case 'repositories': return Response.json({ total_count: 1, repositories: [repo] });
      case '20': return Response.json(repo);
      case '7': return Response.json({ id: 40, number: 7, title: 'Fixture', state: 'open',
        head: { repo, ref: 'topic', sha: headSha }, base: { repo, ref: 'main', sha: baseSha } });
      case 'check-suites': return Response.json({ total_count: 0, check_suites: [] });
      case 'check-runs': return Response.json({ total_count: 0, check_runs: [] });
      case 'statuses': return Response.json([]);
      default: assert.fail('Unexpected GitHub API call');
    }
  }, clock, slug, visibility, intake);
}
`);
  return buildSea(dir, env, 'fixture-hub.exe', fileURLToPath(new URL('./launcher.cjs', import.meta.url)),
    { ...paths, 'project-overview/real-review-server.mjs': paths[reader], [reader]: fixtureReader });
}

async function installedReview(t, mode) {
  const dir = mkdtempSync(join(realpathSync.native(tmpdir()), 'registered-sea-'));
  const env = { ...fixtureEnvironment(dir), LOCALAPPDATA: dir };
  const workerTemp = join(dir, 'worker-temp');
  const workspaceRoot = join(dir, 'workspace');
  const stateDir = join(dir, 'state');
  const codexHome = join(dir, 'fake-codex-home');
  for (const path of [workerTemp, workspaceRoot, stateDir, codexHome]) mkdirSync(path);
  const cleanups = [];
  try {
    const file = (name, content) => {
      const path = join(dir, name);
      writeFileSync(path, content);
      return path;
    };
    const gitEnv = { ...env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_ATTR_NOSYSTEM: '1', GIT_ALLOW_PROTOCOL: '', GIT_TERMINAL_PROMPT: '0' };
    const git = (...args) => execFileSync(gitExe, args, {
      cwd: dir, env: gitEnv, encoding: 'utf8', timeout: 10_000,
    }).trim();
    const checkout = join(dir, 'checkout');
    const filename = 'fixture.txt';
    const target = join(checkout, filename);
    git('init', '--template=', '-q', checkout);
    git('-C', checkout, 'config', 'core.autocrlf', 'false');
    const commit = () => git('-C', checkout, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid',
      '-c', 'commit.gpgSign=false', 'commit', '-qm', 'fixture');
    writeFileSync(target, 'base\n');
    git('-C', checkout, 'add', filename);
    commit();
    const baseSha = git('-C', checkout, 'rev-parse', 'HEAD');
    writeFileSync(target, before);
    git('-C', checkout, 'add', filename);
    commit();
    const headSha = git('-C', checkout, 'rev-parse', 'HEAD');
    git('-C', checkout, 'checkout', '--detach', '-q', headSha);

    const observationPath = file('observation.json', JSON.stringify({ baseSha, headSha }));
    const path = join(dir, 'queue.sqlite');
    const hubExe = createFixtureHub(dir, env, observationPath, path);
    const executable = buildSea(dir, env, 'codex.exe', file('editor.cjs', `
const assert = require('node:assert/strict');
const fs = require('node:fs');
const args = process.argv.slice(2);
assert.deepEqual(args, ['-a', 'never', 'exec', '-s', 'workspace-write', '--ephemeral', '--ignore-user-config',
  '--ignore-rules', '-m', 'gpt-6.2-sol', '-c', 'windows.sandbox="mxc"', '-c',
  'sandbox_workspace_write.network_access=false', '-c', 'web_search="disabled"', '--disable', 'shell_tool',
  '--disable', 'plugins', '--disable', 'remote_plugin', '--disable', 'skill_mcp_dependency_install', '--json', '-']);
assert.deepEqual(JSON.parse(fs.readFileSync(0, 'utf8').split('\\n')[1]), ${JSON.stringify({ file: filename, before, after })});
assert.equal(process.cwd(), ${JSON.stringify(checkout)});
assert.equal(process.env.CODEX_HOME, ${JSON.stringify(codexHome)});
assert.equal(process.env.TEMP, ${JSON.stringify(workerTemp)});
assert.equal(process.env.PATH ?? '', '');
assert.equal(fs.readFileSync(${JSON.stringify(filename)}, 'utf8'), ${JSON.stringify(before)});
fs.writeFileSync(${JSON.stringify(join(workerTemp, 'launched'))}, '', { flag: 'wx' });
fs.writeFileSync(${JSON.stringify(filename)}, ${JSON.stringify(after)});
console.log(JSON.stringify({ type: 'item.completed', item: { type: 'file_change', status: 'completed' } }));
console.log(JSON.stringify({ type: 'turn.completed' }));
`));
    const tls = certificate(openssl, env);
    const client = certificate(openssl, env);
    const fingerprint = new X509Certificate(client.cert).fingerprint256;
    const serverKey = file('server-key.pem', tls.key);
    const caFile = file('server.pem', tls.cert);
    const keyFile = file('runner-key.pem', client.key);
    const certFile = file('runner.pem', client.cert);
    const queue = openHub(path);
    cleanups.push(() => queue.close());
    const intake = join(dir, 'intake.sqlite');
    initReviewIntake(intake);
    const at = new Date().toISOString();
    const dataPath = file('tasks.json', JSON.stringify({
      schemaVersion: 1, revision: 1, seededAt: at, updatedAt: at, sourceNote: 'Synthetic', sourceThread: null,
      tasks: [{ id: taskId, project: 'Hub', title: 'Fixture', status: '未確認', nextAction: 'Review', owner: 'Fixture',
        deadline: null, updatedAt: at, verifiedAt: null, sourceUrl: `https://github.com/${repository}/pull/7`,
        progressThread: null, progressRef: null, notes: '', completionNote: '' }], history: [],
    }));
    const hub = start(t, hubExe, ['--data', dataPath, '--port', '0'], dir, {
      ...env, HUB_LOCAL_REVIEW_REPOSITORY: repository, HUB_REVIEW_INTAKE_DB: intake,
      HUB_REVIEW_INTAKE_OPERATOR_KEY: operatorKey, HUB_REVIEW_INTAKE_TASK_ID: taskId,
      HUB_REVIEW_CORRECTION_CHECKOUT: checkout, HUB_REVIEW_CORRECTION_GIT: gitExe,
      HUB_REVIEW_CORRECTION_FILE: filename, HUB_REVIEW_CORRECTION_EXPECTED_SHA256: hash(after),
      HUB_REVIEW_REGISTERED_QUEUE_DB: path, HUB_REVIEW_REGISTERED_RUNNER: runner,
      HUB_REVIEW_REGISTERED_FINGERPRINT: fingerprint, HUB_REVIEW_REGISTERED_REPO_ID: repoId,
      HUB_REVIEW_REGISTERED_EXPECTED_BYTES: String(Buffer.byteLength(after)),
      HUB_REVIEW_REGISTERED_PORT: '0', HUB_REVIEW_REGISTERED_TLS_KEY: serverKey, HUB_REVIEW_REGISTERED_TLS_CERT: caFile,
      ...githubFixture,
      HUB_GITHUB_INSTALLATION_TOKEN: 'ghs_fixture',
      HUB_GITHUB_TOKEN_EXPIRES_AT: new Date(Date.now() + 3600_000).toISOString(),
    });
    cleanups.push(hub.stop);
    const [, origin] = await hub.wait(/Xpotato Hub: (http:\/\/127\.0\.0\.1:\d+)\/project\//u);
    const [, url] = await hub.wait(/Registered Runner HTTPS: (https:\/\/127\.0\.0\.1:\d+)\/runner\/v1\//u);
    const startup = await fetch(origin + '/management', { method: 'HEAD', signal: AbortSignal.timeout(5_000) });
    assert.equal(startup.status, 200);
    assert.equal(startup.headers.get('X-Hub-Provider-Startup'),
      'v1; runner-review=settings-validated; owner-binding=unverified; provider-grants=unverified; observations=unavailable');
    const config = { url, caFile, certFile, keyFile, executable, codexHome, workspaceRoot, stateDir };
    const configPath = file('runner.json', JSON.stringify(config));
    const send = (action, body, identity = client) => runnerRequest({ url, ca: tls.cert, ...identity }, action, body);
    const invoke = async (command, input) => {
      const child = runFile(runnerExe, [configPath, command], { cwd: dir, env, timeout: 25_000, windowsHide: true });
      child.child.stdin.end(input);
      return JSON.parse((await child).stdout);
    };
    const operator = { authorization: `Bearer ${operatorKey}` };
    const browser = { origin, 'sec-fetch-site': 'same-origin', 'x-hub-review': '1' };
    const intakeRequest = async (operation, fields = {}, headers = operator, elevated = true) => {
      const response = await fetch(origin + '/local-review/api/intake' + (elevated ? '-operator' : ''), {
        method: 'POST', headers: { 'content-type': 'application/json', ...headers },
        body: JSON.stringify({ operation, taskId, baseSha, headSha, ...fields }),
        signal: AbortSignal.timeout(15_000),
      });
      return { status: response.status, body: await response.json() };
    };
    assert.equal((await invoke('join', queue.invite(runner).token)).state, 'pending');
    await assert.rejects(send('claim', claim), { status: 403 });
    queue.approve(runner, fingerprint);
    queue.approveGit(runner, fingerprint, repoId);
    await assert.rejects(send('claim', claim, certificate(openssl, env)), { status: 403 });
    await assert.rejects(send('claim', { ...claim, argv: ['anything'] }), { status: 400 });
    await assert.rejects(invoke('run'), error => error.code === 1 && /Expected the registered correction profile/u.test(error.stderr));

    queue.dispatch(runner, 'ordinary-work', sumBrief('17, 25'));
    const identity = { fingerprint, validFrom: Date.parse(new X509Certificate(client.cert).validFrom) };
    const ordinary = queue.claim(identity);
    const ordinaryPair = { workId: ordinary.workId, attemptId: ordinary.attemptId };
    assert.equal(await send('claim', claim), null);
    await assert.rejects(send('start', ordinaryPair), { status: 403 });
    await assert.rejects(send('result', { ...ordinaryPair, result: { status: 'completed', answer: 42 } }), { status: 403 });
    assert.equal(queue.inspect().tasks[0].startedAt, null);
    queue.reconcile(runner, ordinary.workId, ordinary.attemptId, 'not-started-confirmed', 'Synthetic isolation check');
    const inspected = await intakeRequest('inspect');
    assert.equal(inspected.status, 200, JSON.stringify(inspected));
    const { scopeId } = inspected.body.scope;
    const attemptId = `correction:${scopeId}`;
    assert.equal((await intakeRequest('submit', { scopeId, feedback: 'Fix the fixture text' }, browser, false)).status, 200);
    assert.equal((await intakeRequest('direct', { scopeId }, {}, false)).status, 403);
    assert.equal((await intakeRequest('direct', { scopeId, baseSha: 'e'.repeat(40) }, browser, false)).status, 409);
    assert.equal((await intakeRequest('direct', { scopeId, executable }, browser, false)).status, 400);
    assert.equal(await send('claim', claim), null);
    const scope = { runner, fingerprint, repoId, taskId, attemptId, repositoryId: '20', prId: '40', number: 7,
      baseSha, headSha, file: filename, expectedBytes: Buffer.byteLength(after), expectedSha256: hash(after) };
    const registeredCorrection = { scope, checkout, git: gitExe, temp: workerTemp, mxcConfirmed: true, before, after };
    const configure = (approval, additions = {}) => writeFileSync(configPath,
      JSON.stringify({ ...config, ...additions, registeredCorrection: approval }));
    configure(registeredCorrection, { url: url.replace('127.0.0.1', 'localhost') });
    await assert.rejects(invoke('run'), error => error.code === 1 && /loopback Runner/u.test(error.stderr));
    configure({ ...registeredCorrection, after: 'wrong bytes' });
    await assert.rejects(invoke('run'), error => error.code === 1 && /approved UTF-8 text/u.test(error.stderr));
    configure(mode === 'scope-mismatch' ? { ...registeredCorrection, scope: { ...scope, taskId: 'other-task' } }
      : registeredCorrection);
    assert.deepEqual(readdirSync(workerTemp), []);
    let watcher;
    if (mode !== 'scope-mismatch') {
      watcher = start(t, runnerExe, [configPath, 'watch'], dir, env);
      cleanups.push(watcher.stop);
      await until(() => readdirSync(stateDir).some(name => name.startsWith('correction-')),
        'The Runner watcher did not open its outbox before release');
    }
    let release;
    if (mode === 'resident') {
      const supplement = { source: { kind: 'human-clarification', reference: 'Fixture', evidence: 'Pending' },
        interpretation: 'Check before release', unresolved: ['Which text?'] };
      assert.equal((await intakeRequest('supplement', { scopeId, supplement })).body.attempt, null);
      assert.equal((await intakeRequest('direct', { scopeId }, browser, false)).body.error, 'unresolved-input');
      assert.equal(await send('claim', claim), null);
      assert.deepEqual(readdirSync(workerTemp), []);
      writeFileSync(observationPath, JSON.stringify({ baseSha, headSha, unavailableAfterResult: true }));
      release = () => intakeRequest('supplement', { scopeId, supplement: { ...supplement, unresolved: [] } });
      const released = await release();
      assert.equal(released.status, 200, JSON.stringify(released));
      assert.equal(released.body.attempt.registered.state, 'queued');
    } else {
      release = () => intakeRequest('direct', { scopeId }, browser, false);
      const released = await release();
      assert.equal(released.status, 200, JSON.stringify(released));
      assert.deepEqual(released.body.attempt.registered, { state: 'queued' });
      assert.equal(Object.hasOwn(released.body, 'supplement'), false);
    }
    if (mode === 'scope-mismatch') {
      await assert.rejects(invoke('run'), error => error.code === 1 && /does not match local approval/u.test(error.stderr));
      const assignment = await send('claim', claim);
      assert.equal(assignment.workId, scopeId);
      writeFileSync(observationPath, JSON.stringify({ baseSha: 'e'.repeat(40), headSha }));
      await assert.rejects(send('start', { workId: assignment.workId, attemptId: assignment.attemptId }), { status: 409 });
      const queued = queue.inspect().tasks.find(task => task.workId === scopeId);
      assert.equal(queued.startedAt, null);
      assert.equal(queued.result, null);
      assert.equal(readFileSync(target, 'utf8'), before);
      assert.deepEqual(readdirSync(workerTemp), []);
      return;
    }
    const [, resultLine] = await watcher.wait(/^(\{"state":"returned".+\})$/u);
    const outcome = JSON.parse(resultLine);
    assert.equal(outcome.workId, scopeId);
    assert.equal(outcome.result.status, 'verified');
    assert.equal(outcome.result.fileSha256, hash(after));
    assert.equal(outcome.result.headSha, headSha);
    assert.deepEqual(outcome.result.changedPaths, [filename]);
    assert.equal(outcome.result.fileBytes, Buffer.byteLength(after));
    assert.deepEqual((await invoke('run')), { state: 'idle', replayed: 0 });
    const ledger = new DatabaseSync(intake, { readOnly: true });
    const storedAttempt = () => JSON.parse(ledger.prepare('SELECT attempt FROM intake WHERE id = ?').get(scopeId).attempt);
    let finished;
    try {
      if (mode === 'resident') {
        const pending = await until(() => {
          const attempt = storedAttempt();
          return attempt.registered.state === 'pending-verification' && attempt;
        }, 'The accepted Runner result did not enter pending verification');
        assert.equal(pending.attemptId, attemptId);
        assert.equal(pending.registered.assignmentId, queue.inspect().tasks.find(task => task.workId === scopeId).attemptId);
        assert.equal(pending.receipt, undefined);
        writeFileSync(observationPath, JSON.stringify({ baseSha, headSha }));
      }
      await until(() => storedAttempt().status === 'completed', 'The Hub did not record an automatic receipt');
      finished = await intakeRequest('inspect');
    } finally {
      ledger.close();
    }
    assert.equal(finished.status, 200, JSON.stringify(finished));
    assert.equal(finished.body.state, 'acknowledged');
    assert.equal(finished.body.attempt.receipt.diffSha256, outcome.result.diffSha256);
    const replay = await release();
    assert.equal(replay.status, 200, JSON.stringify(replay));
    assert.equal(replay.body.attempt.attemptId, attemptId);
    assert.deepEqual(replay.body.attempt.receipt, finished.body.attempt.receipt);
    assert.equal(git('-C', checkout, 'rev-parse', 'HEAD'), headSha);
    assert.equal(git('-C', checkout, 'status', '--porcelain'), 'M fixture.txt');
    assert.equal(readFileSync(target, 'utf8'), after);
    assert.deepEqual(readdirSync(workerTemp), ['launched']);
    assert.deepEqual(readdirSync(workspaceRoot), []);
    const recorded = queue.inspect().tasks.find(task => task.workId === scopeId);
    assert.equal(queue.inspect().tasks.filter(task => task.release).length, 1);
    assert.deepEqual(recorded.result, outcome.result);
    queue.revoke(runner);
    await assert.rejects(send('result', { workId: scopeId, attemptId: recorded.attemptId, result: recorded.result }),
      { status: 403 });
  } finally {
    try {
      for (const cleanup of cleanups.reverse()) await cleanup();
    } finally {
      rmSync(dir, { recursive: true, maxRetries: 10, retryDelay: 100 });
    }
  }
}

const requiresBinaries = {
  skip: (process.platform !== 'win32' || process.versions.node.split('.')[0] !== '26' ||
    ![runnerExe, gitExe, openssl].every(path => path && isAbsolute(path))) &&
    'Requires Windows Node 26, the built Runner, native Git and OpenSSL',
  timeout: 100_000,
};
for (const mode of ['direct', 'resident']) {
  test(`Windows SEA Hub and Runner complete an explicit ${mode} release automatically`, requiresBinaries,
    t => installedReview(t, mode));
}
test('Windows SEA rejects a mismatched local approval and a stale base before starting', requiresBinaries,
  t => installedReview(t, 'scope-mismatch'));

async function fileHash(path) {
  const digest = createHash('sha256');
  for await (const chunk of createReadStream(path)) digest.update(chunk);
  return digest.digest('hex');
}

async function diagnoseInstalledSelector(executable, dataPath) {
  const profile = await readWindowsInstallProfile();
  if (!profile) return 'windows-profile-unavailable';
  const { localAppData, ownerSid } = profile;
  const applicationRoot = join(localAppData, 'Xpotato', 'hub');
  if (executable !== join(applicationRoot, 'xpotato-hub.exe') ||
      dataPath !== join(localAppData, 'Xpotato', 'data', 'hub', 'tasks.json')) return 'installed-path-mismatch';
  const { result, stage } = await probeProviderOwnerBindingFixture(applicationRoot, ownerSid);
  if (!result) return `native-snapshot-unavailable (${stage})`;
  const policy = { protectedDirectory: applicationRoot, expectedOwnerSid: ownerSid,
    trustedSids: ['S-1-5-18', 'S-1-5-32-544'] };
  const { verified, rejectedEntry, rejectedReason } = inspectProviderOwnerBindingPolicyFixture(policy, result.snapshot);
  if (!verified) return rejectedEntry ? `owner-acl-policy-rejected (${rejectedEntry}) [${rejectedReason}]`
    : 'owner-acl-policy-rejected';
  const binding = parseProviderOwnerBinding(result.bytes);
  return binding?.runnerId === runner && binding.endpointId === 'fixture-device' && binding.profileId === 'fixture-profile'
    ? 'source-selector-validated' : 'fixture-selector-mismatch';
}

const providerCase = process.env.HUB_PROVIDER_SEA_CASE;
test('Stock Windows Hub and Runner SEA diagnose live provider registration', {
  skip: !providerCase && 'Run the hosted Windows provider registration smoke step',
  timeout: 100_000,
}, async t => {
  assert.equal(process.platform, 'win32');
  assert.equal(process.versions.node.split('.')[0], '26');
  assert.equal(process.env.HUB_PROVIDER_REGISTRATION_CI, 'github-hosted');
  assert.ok(['outside-known-folder', 'installed'].includes(providerCase));
  const providerScratch = process.env.HUB_PROVIDER_SEA_SCRATCH;
  const stockHub = process.env.HUB_SEA_TEST_EXE;
  const installedHub = process.env.HUB_PROVIDER_SEA_INSTALLED_EXE;
  assert.ok([providerScratch, stockHub, runnerExe, gitExe, openssl, ...(providerCase === 'installed' ? [installedHub] : [])]
    .every(path => typeof path === 'string' && /^[a-z]:\\/iu.test(path)), 'Use absolute local Windows paths');
  assert.doesNotMatch(realpathSync.native(stockHub), /\\Xpotato\\hub\\xpotato-hub\.exe$/u);
  const fixture = {
    schemaVersion: 1, revision: 1, seededAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z',
    sourceNote: 'provider-registration-sea-fixture', sourceThread: null, tasks: [], history: [],
  };
  let hubExe;
  let dataPath;
  if (providerCase === 'installed') {
    hubExe = realpathSync.native(installedHub);
    assert.equal(hubExe, installedHub, 'Use the canonical installed executable path');
    assert.match(hubExe, /\\Xpotato\\hub\\xpotato-hub\.exe$/u);
    assert.equal(await fileHash(hubExe), await fileHash(stockHub), 'Installed Hub must be the stock SEA binary');
    dataPath = join(dirname(hubExe), '..', 'data', 'hub', 'tasks.json');
    assert.equal(realpathSync.native(dataPath), dataPath, 'Use a canonical synthetic Hub ledger path');
    assert.ok(isDeepStrictEqual(JSON.parse(readFileSync(dataPath, 'utf8')), fixture), 'Use the dedicated synthetic Hub ledger');
  }

  const dir = mkdtempSync(join(realpathSync.native(providerScratch), 'provider-sea-'));
  try {
    const env = fixtureEnvironment(dir);
    let defaultFailure;
    if (providerCase === 'installed') {
      const defaultHub = start(t, hubExe, ['--data', dataPath, '--port', '0'], dir, env);
      try {
        const [, origin] = await defaultHub.wait(/^Xpotato Hub: (http:\/\/127\.0\.0\.1:[0-9]+)\/project\/$/u);
        const project = await fetch(origin + '/project/', { redirect: 'error', signal: AbortSignal.timeout(5_000) });
        assert.equal(project.status, 200, 'Installed default /project/');
        assert.match(await project.text(), /<script type="module" src="\.\/app\.mjs">/u);
        const management = await fetch(origin + '/management', { redirect: 'error', signal: AbortSignal.timeout(5_000) });
        assert.equal(management.status, 200, 'Installed default /management');
        assert.equal(management.headers.get('X-Hub-Local-Management'), 'available');
        assert.equal(management.headers.get('X-Hub-Provider-Startup'),
          'v1; runner-review=not-configured; owner-binding=unverified; provider-grants=unverified; observations=unavailable');
        assert.match(await management.text(), /<script type="module" src="\/management\.mjs">/u);
      } catch (error) {
        defaultFailure = error;
        console.error('[installed-default] Loopback Web check failed.', error);
      } finally {
        await defaultHub.stop();
      }
      if (!defaultFailure) {
        console.log('[installed-default] Passed loopback Web checks for /project/ and /management.');
      }
    }
    const file = (name, content) => {
      const path = join(dir, name);
      writeFileSync(path, content, { flag: 'wx' });
      return path;
    };
    const server = certificate(openssl, env);
    const client = certificate(openssl, env);
    const fingerprint = new X509Certificate(client.cert).fingerprint256;
    const caFile = file('hub.pem', server.cert);
    const keyFile = file('runner-key.pem', client.key);
    const certFile = file('runner.pem', client.cert);
    const tlsKey = file('hub-key.pem', server.key);
    const intake = join(dir, 'intake.sqlite');
    const queuePath = join(dir, 'queue.sqlite');
    const checkout = join(dir, 'checkout');
    mkdirSync(checkout);
    initReviewIntake(intake);
    const hubEnv = {
      ...env, ...githubFixture,
      // Startup requires a reader function. Without a token, its own adapter
      // rejects any accidental observation before fetch. The ledgers are empty.
      HUB_LOCAL_REVIEW_REPOSITORY: repository, HUB_REVIEW_INTAKE_DB: intake,
      HUB_REVIEW_INTAKE_OPERATOR_KEY: operatorKey, HUB_REVIEW_INTAKE_TASK_ID: taskId,
      HUB_REVIEW_CORRECTION_CHECKOUT: checkout, HUB_REVIEW_CORRECTION_GIT: gitExe,
      HUB_REVIEW_CORRECTION_FILE: 'fixture.txt', HUB_REVIEW_CORRECTION_EXPECTED_SHA256: hash(after),
      HUB_REVIEW_REGISTERED_QUEUE_DB: queuePath, HUB_REVIEW_REGISTERED_RUNNER: runner,
      HUB_REVIEW_REGISTERED_FINGERPRINT: fingerprint, HUB_REVIEW_REGISTERED_REPO_ID: repoId,
      HUB_REVIEW_REGISTERED_EXPECTED_BYTES: String(Buffer.byteLength(after)),
      HUB_REVIEW_REGISTERED_PORT: '0', HUB_REVIEW_REGISTERED_TLS_KEY: tlsKey, HUB_REVIEW_REGISTERED_TLS_CERT: caFile,
    };
    const command = 'provider-registration-status';
    const runHub = async (exe, tasks, name, selector, check) => {
      const hub = start(t, exe, ['--data', tasks, '--port', '0'], dir, hubEnv);
      try {
        const [, origin] = await hub.wait(/Xpotato Hub: (http:\/\/127\.0\.0\.1:\d+)\/project\//u);
        const [, url] = await hub.wait(/Registered Runner HTTPS: (https:\/\/127\.0\.0\.1:\d+)\/runner\/v1\//u);
        const startup = await fetch(origin + '/management', { method: 'HEAD', signal: AbortSignal.timeout(5_000) });
        assert.equal(startup.status, 200);
        const actual = startup.headers.get('X-Hub-Provider-Startup');
        const expected = `v1; runner-review=settings-validated; owner-binding=${selector}; provider-grants=unverified; observations=unavailable`;
        if (actual !== expected && providerCase === 'installed') {
          console.log(`Installed selector source probe: ${await diagnoseInstalledSelector(exe, tasks)}`);
        }
        assert.equal(actual, expected,
          'The stock launcher must validate the installed selector, including the native path and ancestor ACL checks');
        const config = file(name, JSON.stringify({ url, caFile, certFile, keyFile,
          executable: join(dir, 'unused.exe'), codexHome: dir, workspaceRoot: dir, stateDir: dir }));
        await check((action, input) => {
          const child = runFile(runnerExe, [config, action], { cwd: dir, env, timeout: 25_000, windowsHide: true });
          child.child.stdin.end(input);
          return child;
        });
      } finally {
        await hub.stop();
      }
    };
    const denied = message => error => error.code === 1 && error.stdout === '' && error.stderr.includes(message);
    const queue = openHub(queuePath);
    try {
      const approve = async invoke => {
        const { stdout } = await invoke('join', queue.invite(runner).token);
        assert.equal(JSON.parse(stdout).state, 'pending');
        assert.equal(queue.approve(runner, fingerprint).state, 'active');
        assert.equal(JSON.parse((await invoke('status')).stdout).state, 'active');
      };
      if (providerCase === 'outside-known-folder') {
        const uninstalledData = file('uninstalled.json', JSON.stringify(fixture));
        await runHub(stockHub, uninstalledData, 'uninstalled-runner.json', 'unverified', async invoke => {
          await approve(invoke);
          await assert.rejects(invoke(command), denied('Runner route not found'));
        });
      } else {
        await runHub(hubExe, dataPath, 'installed-runner.json', 'selector-validated', async invoke => {
          await approve(invoke);
          const status = async () => JSON.parse((await invoke(command)).stdout);
          assert.deepEqual(await status(), { registered: false });
          queue.bindWindowsProviderTarget(runner, fingerprint, 'fixture-device', 'fixture-profile');
          assert.deepEqual(await status(), { registered: true });
          assert.equal(queue.revoke(runner).state, 'revoked');
          await assert.rejects(invoke(command), denied('Runner is not authorized'));
        });
      }
      assert.deepEqual(queue.inspect().tasks, []);
    } finally {
      queue.close();
    }
    if (defaultFailure) throw defaultFailure;
  } finally {
    rmSync(dir, { recursive: true, maxRetries: 10, retryDelay: 100 });
  }
});
