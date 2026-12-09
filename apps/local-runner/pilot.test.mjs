import assert from 'node:assert/strict';
import { execFile, spawnSync } from 'node:child_process';
import { createHash, X509Certificate } from 'node:crypto';
import { constants, createReadStream, existsSync } from 'node:fs';
import { copyFile, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join } from 'node:path';
import { tmpdir } from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import { Duplex, Readable } from 'node:stream';
import { createServer as createHttpServer } from 'node:http';
import { Agent } from 'node:https';
import { connect as tlsConnect } from 'node:tls';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import test from 'node:test';
import { createRunnerServer, runnerRequest } from './transport.mjs';
import { openHub } from './storage.mjs';
import { openOutbox } from './sqlite.mjs';
import { runOnce, codexInvocation, parseOutput } from './runner.mjs';
import { PROFILE, sumBrief } from './protocol.mjs';
import { MAX_TEXT_BYTES, REVIEW_PROFILE, reviewSnapshot } from './document-review.mjs';
import { CORRECTION_PROFILE, GIT_PROFILE, gitScope } from './git-contract.mjs';
import { createOwnerEnrollmentHandler } from '../local-hub/owner-enrollment.mjs';
import { createSupervisedCorrection } from '../local-hub/supervised-correction.mjs';
import { createPublicCorrectionCheck, createRegisteredCorrection } from './registered-correction.mjs';
import { identity, inspect, localPath, version } from './workspace-paths.mjs';

const briefA = sumBrief('17, 25');
const briefB = sumBrief('101, -9, 8');
const result = (answer) => ({ status: 'completed', answer });
const durableRoot = process.env.HUB_PILOT_TEST_ROOT;

const gitOpenSsl = 'C:\\Program Files\\Git\\mingw64\\bin\\openssl.exe';
const openssl = process.env.HUB_PILOT_OPENSSL || (existsSync(gitOpenSsl) ? gitOpenSsl : 'openssl');
const opensslAvailable = spawnSync(openssl, ['version'], { stdio: 'ignore' }).status === 0;
const fixtureGit = process.env.HUB_GIT_TEST_EXE;
const nativeCodex = process.env.HUB_REGISTERED_CORRECTION_CODEX;
const publicFixture = 'Xpotato1024/hub-github-fixture';
const publicHead = '0e8c0a9c01d22e3c69f501977006fd81e2fe2e15';

function certificate() {
  const proc = spawnSync(openssl, ['req', '-x509', '-newkey', 'ec',
    '-pkeyopt', 'ec_paramgen_curve:P-256', '-noenc', '-days', '1',
    '-subj', '/CN=pilot-fixture', '-addext', 'subjectAltName=IP:127.0.0.1',
    '-keyout', '-', '-out', '-'], { encoding: 'utf8' });
  assert.equal(proc.status, 0, proc.error?.message ?? proc.stderr);
  const [key] = proc.stdout.match(/-----BEGIN PRIVATE KEY-----[\s\S]+?-----END PRIVATE KEY-----/);
  const [cert] = proc.stdout.match(/-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----/);
  return { key, cert };
}

function memoryAgent(server) {
  const agent = new Agent({ maxCachedSessions: 0 });
  agent.createConnection = (options) => {
    const side = () => new Duplex({
      read() {},
      write(chunk, encoding, callback) { this.peer.push(chunk); callback(); },
      final(callback) { this.peer.push(null); callback(); },
      destroy(error, callback) { this.peer?.push(null); callback(error); },
    });
    const client = side();
    const peer = side();
    client.peer = peer;
    peer.peer = client;
    server.emit('connection', peer);
    return tlsConnect({ ...options, socket: client });
  };
  return agent;
}

test('the host-memory CLI opts in and completes scheduled work over loopback mTLS', {
  skip: !opensslAvailable && 'OpenSSL is required for ephemeral TLS certificates',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'hub-host-memory-'));
  let now = Date.now();
  let hub;
  let server;
  try {
    hub = openHub(':memory:', () => now);
    const tls = certificate();
    const client = certificate();
    server = createRunnerServer(hub, tls);
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', resolve);
    });

    const url = `https://127.0.0.1:${server.address().port}`;
    const runner = 'host-memory-fixture';
    const fingerprint = new X509Certificate(client.cert).fingerprint256;
    now = Date.now();
    const { token } = hub.invite(runner);
    const peer = { url, ca: tls.cert, ...client };
    assert.equal((await runnerRequest(peer, 'join', { token })).state, 'pending');
    const plan = { kind: 'host-memory', planRevision: 1 };
    const firstUtc = new Date(now + 60_000).toISOString();
    const id = 'scheduled-host-memory-fixture';
    await assert.rejects(runnerRequest(peer, 'host-memory-opt-in',
      { hostMemoryProfile: 'builtin-host-memory-v1' }), { status: 403 });
    hub.approve(runner, fingerprint);
    assert.throws(() => hub.createSchedule(id, runner, firstUtc, '60', plan), { status: 403 });

    const caPath = join(root, 'ca.pem');
    const certPath = join(root, 'runner.pem');
    const keyPath = join(root, 'runner-key.pem');
    const configPath = join(root, 'runner.json');
    const stateDir = join(root, 'state');
    await Promise.all([
      writeFile(caPath, tls.cert),
      writeFile(certPath, client.cert),
      writeFile(keyPath, client.key, { mode: 0o600 }),
      mkdir(stateDir),
      writeFile(configPath, JSON.stringify({ url, caFile: caPath, certFile: certPath, keyFile: keyPath, stateDir })),
    ]);

    const cli = fileURLToPath(new URL('./cli.mjs', import.meta.url));
    const run = () => promisify(execFile)(process.execPath, [cli, configPath, 'run-host-memory'], {
      cwd: root, env: {}, timeout: 15_000, windowsHide: true,
    }).catch(() => assert.fail('The host-memory CLI exited unsuccessfully'));

    await run();
    hub.createSchedule(id, runner, firstUtc, '60', plan);
    now = Date.parse(firstUtc);
    hub.tickSchedules();
    await run();

    const schedules = hub.scheduleOverview().schedules.filter(schedule => schedule.scheduleId === id);
    assert.equal(schedules.length, 1);
    const { lastResult } = schedules[0];
    assert.ok(lastResult?.result.status === 'completed', 'Expected a completed scheduled result');
    assert.ok(Number.isSafeInteger(lastResult.result.totalBytes), 'Expected a valid memory sample');
    assert.ok(Number.isSafeInteger(lastResult.result.freeBytes), 'Expected a valid memory measurement');
  } finally {
    try {
      if (server?.listening) await new Promise(resolve => server.close(resolve));
    } finally {
      try { hub?.close(); } finally { await rm(root, { recursive: true, force: true }); }
    }
  }
});

test('private owner decisions apply only to the exact mTLS enrollment in the queue', {
  skip: !opensslAvailable && 'OpenSSL is required for ephemeral TLS certificates',
}, async (t) => {
  const hub = openHub(':memory:');
  t.after(() => hub.close());
  const tls = certificate();
  async function listen(server) {
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', resolve);
    });
    t.after(() => new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve())));
    return server.address().port;
  }
  const runnerPort = await listen(createRunnerServer(hub, tls, { enrollmentOnly: true }));
  const endpoint = { url: `https://127.0.0.1:${runnerPort}`, ca: tls.cert };
  const queueId = hub.correctionQueueId();
  const issuer = 'owner-fixture';
  const origin = 'https://hub.example.test';
  const cases = new WeakMap();
  const config = { queue: hub, origin, issuer, verifyPrivateOwnerCase: context => cases.get(context) };
  assert.throws(() => createOwnerEnrollmentHandler({ queue: hub, origin, issuer }), TypeError);
  assert.throws(() => createOwnerEnrollmentHandler({ ...config, origin: 'http://localhost' }), TypeError);
  const handle = createOwnerEnrollmentHandler(config);

  function request(action, body, context, options = {}) {
    const req = Readable.from([Buffer.from(JSON.stringify(body))]);
    Object.assign(req, {
      method: options.method ?? 'POST',
      url: '/api/local/owner-enrollment/' + action,
      headersDistinct: {
        origin: options.origins ?? [origin],
        'content-type': ['application/json'],
        'tailscale-user-login': ['owner@example.test'],
        authorization: ['Bearer fixture'],
      },
    });
    return handle(req, context);
  }

  async function join(runner, bound = true) {
    const credentials = certificate();
    const cert = new X509Certificate(credentials.cert);
    const fingerprint = cert.fingerprint256;
    const peer = { fingerprint, validFrom: Date.parse(cert.validFrom), validTo: Date.parse(cert.validTo) };
    const { token } = hub.invite(runner, bound ? fingerprint : undefined);
    const send = (action, body) => runnerRequest({ ...endpoint, ...credentials }, action, body);
    if (bound) {
      await assert.rejects(runnerRequest({ ...endpoint, ...tls }, 'join', { token }), { status: 403 });
    }
    assert.equal((await send('join', { token })).state, 'pending');
    const target = { caseId: 'case-' + runner, queueId, runner, fingerprint };
    function verified(action, overrides = {}) {
      const context = {};
      cases.set(context, { ...target, issuer, action, expiresAt: peer.validTo,
        peer: action === 'approve' ? peer : undefined, ...overrides });
      return context;
    }
    return { target, send, verified };
  }

  const { target, send, verified } = await join('owner-bound');
  const approve = verified('approve');
  const revoke = verified('revoke', { caseId: 'case-revoke' });
  const revokeTarget = { ...target, caseId: 'case-revoke' };
  const ownerPort = await listen(createHttpServer(async (req, res) => {
    try {
      await handle(req);
      res.writeHead(200);
    } catch (error) {
      res.writeHead(error.status ?? 500);
    }
    res.end();
  }));
  const unauthorized = await fetch(`http://127.0.0.1:${ownerPort}/api/local/owner-enrollment/approve`, {
    method: 'POST',
    headers: { origin, 'content-type': 'application/json', 'tailscale-user-login': 'owner@example.test',
      authorization: 'Bearer fixture', connection: 'close' },
    body: JSON.stringify(target),
  });
  assert.equal(unauthorized.status, 403);
  await assert.rejects(request('approve', target, {}), { status: 403 });
  await assert.rejects(request('approve', target, approve, { method: 'GET' }), { status: 405 });
  await assert.rejects(request('approve?case=other', target, approve), { status: 404 });
  await assert.rejects(request('approve', target, approve, { origins: [origin, origin] }), { status: 403 });
  await assert.rejects(request('approve', { ...target, peer: {} }, approve), { status: 400 });
  await assert.rejects(request('approve', { ...target, caseId: 'x'.repeat(512) }, approve), { status: 413 });
  await assert.rejects(request('revoke', target, approve), { status: 403 });
  await assert.rejects(request('approve', { ...target, caseId: 'other' }, approve), { status: 403 });
  await assert.rejects(request('approve', { ...target, queueId: 'other' }, approve), { status: 403 });
  await assert.rejects(request('approve', { ...target, runner: 'other' }, approve), { status: 403 });
  await assert.rejects(request('approve', target, verified('approve', { issuer: 'other' })), { status: 403 });
  await assert.rejects(request('approve', target, verified('approve', { expiresAt: 0 })), { status: 403 });
  await assert.rejects(request('approve', target, verified('approve', { peer: undefined })), { status: 403 });
  await assert.rejects(request('approve', target, verified('approve', { targetBinding: 'other' })), { status: 409 });
  assert.equal((await send('status')).state, 'pending');

  const legacy = await join('owner-legacy', false);
  for (const action of ['approve', 'revoke']) {
    await assert.rejects(request(action, legacy.target, legacy.verified(action)), { status: 409 });
  }
  assert.equal((await legacy.send('status')).state, 'pending');
  await assert.rejects(request('approve', { ...target, fingerprint: legacy.target.fingerprint }, approve),
    { status: 403 });

  assert.equal((await request('approve', target, approve)).state, 'active');
  assert.equal((await send('status')).state, 'active');
  await assert.rejects(request('approve', target, approve), { status: 409 });
  assert.equal((await request('revoke', revokeTarget, revoke)).state, 'revoked');
  assert.equal((await request('revoke', revokeTarget, revoke)).state, 'revoked');
  await assert.rejects(send('status'), { status: 403 });

  const racing = await join('owner-race');
  const raceRevokeTarget = { ...racing.target, caseId: 'case-race-revoke' };
  const [revoked, approved] = await Promise.allSettled([
    request('revoke', raceRevokeTarget, racing.verified('revoke', { caseId: raceRevokeTarget.caseId })),
    request('approve', racing.target, racing.verified('approve')),
  ]);
  assert.equal(revoked.status, 'fulfilled');
  assert.equal(revoked.value.state, 'revoked');
  if (approved.status === 'fulfilled') assert.equal(approved.value.state, 'active');
  else assert.equal(approved.reason.status, 409);
  await assert.rejects(racing.send('status'), { status: 403 });
  await assert.rejects(request('approve', racing.target, racing.verified('approve')), { status: 409 });
});

test('Runner enrollment-only listener isolates loopback mTLS enrollment', {
  skip: !opensslAvailable && 'OpenSSL is required for ephemeral TLS certificates',
}, async (t) => {
  const hub = openHub(':memory:');
  t.after(() => hub.close());
  const tls = certificate();
  const runner = certificate();
  const other = certificate();
  for (const options of [
    { enrollmentOnly: 'true' },
    { enrollmentOnly: true, registrationStatusOnly: true },
    { enrollmentOnly: true, providerOnly: true },
    { enrollmentOnly: true, correctionOnly: true },
    { enrollmentOnly: true, checkReviewBridge: () => assert.fail('Unexpected review bridge') },
  ]) {
    assert.throws(() => createRunnerServer(hub, tls, options), TypeError);
  }

  const server = createRunnerServer(hub, tls, { enrollmentOnly: true });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  t.after(() => new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve())));
  const endpoint = { url: `https://127.0.0.1:${server.address().port}`, ca: tls.cert };
  const send = (action, body, credentials = runner, agent = false) =>
    runnerRequest({ ...endpoint, ...credentials }, action, body, agent);

  const { token } = hub.invite('enrollment-runner');
  await assert.rejects(send('join', { token }, {}), { status: 401 });
  const pending = await send('join', { token });
  assert.equal(pending.state, 'pending');
  assert.deepEqual(await send('status'), pending);
  await assert.rejects(send('status', {}, other), { status: 403 });
  await assert.rejects(send('join', { token }, other), { status: 403 });

  const unverifiedPeer = memoryAgent(server);
  t.after(() => unverifiedPeer.destroy());
  await assert.rejects(send('join', { token }, runner, unverifiedPeer), { status: 404 });
  await assert.rejects(send('status', {}, runner, unverifiedPeer), { status: 404 });

  const fingerprint = new X509Certificate(runner.cert).fingerprint256;
  const active = hub.approve('enrollment-runner', fingerprint);
  assert.equal(active.state, 'active');
  assert.deepEqual(await send('status'), active);
  for (const [action, body] of [
    ['claim', {}],
    ['claim', { reviewProfile: REVIEW_PROFILE }],
    ['claim', { correctionProfile: CORRECTION_PROFILE }],
    ['claim', { gitProfile: GIT_PROFILE }],
    ['start', {}],
    ['result', {}],
    ['provider-registration-status', {}],
    ['provider-observation', {}],
    ['codex-login-claim', {}],
    ['provider-codex-login', {}],
  ]) {
    await assert.rejects(send(action, body), { status: 404, message: 'Runner route not found' });
  }

  assert.equal(hub.revoke('enrollment-runner').state, 'revoked');
  await assert.rejects(send('status'), { status: 403 });
  await assert.rejects(send('join', { token }), { status: 403 });
});

test('Runner CLI enrolls with a transport-only configuration', {
  skip: (!opensslAvailable || !durableRoot) && 'requires OpenSSL and a registered disposable root',
}, async (t) => {
  assert.ok(isAbsolute(durableRoot));
  const dir = await mkdtemp(join(await realpath(durableRoot), 'enrollment-cli-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const hub = openHub(':memory:');
  t.after(() => hub.close());
  const tls = certificate();
  const runner = certificate();
  const server = createRunnerServer(hub, tls, { enrollmentOnly: true });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  t.after(() => new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve())));

  const minimal = {
    url: `https://127.0.0.1:${server.address().port}`,
    caFile: join(dir, 'ca.pem'),
    certFile: join(dir, 'runner.pem'),
    keyFile: join(dir, 'runner-key.pem'),
  };
  await Promise.all([
    writeFile(minimal.caFile, tls.cert),
    writeFile(minimal.certFile, runner.cert),
    writeFile(minimal.keyFile, runner.key, { mode: 0o600 }),
  ]);
  const path = join(dir, 'runner.json');
  const configure = (settings) => writeFile(path, JSON.stringify(settings));
  const exec = promisify(execFile);
  const cli = fileURLToPath(new URL('./cli.mjs', import.meta.url));
  const invoke = (command, input) => {
    const execution = exec(process.execPath, [cli, path, command], { timeout: 10000 });
    execution.child.stdin.end(input);
    return execution;
  };
  const failure = { code: 1, stdout: '' };

  await configure(minimal);
  const fingerprint = new X509Certificate(runner.cert).fingerprint256;
  assert.equal((await invoke('fingerprint')).stdout.trim(), fingerprint);
  await assert.rejects(invoke('join', 'invalid\n'), { ...failure, stderr: 'Invalid invitation input\n' });
  const { token } = hub.invite('cli-enrollment-runner');
  const pending = JSON.parse((await invoke('join', `${token}\n`)).stdout);
  assert.equal(pending.state, 'pending');
  assert.deepEqual(JSON.parse((await invoke('status')).stdout), pending);
  const active = hub.approve('cli-enrollment-runner', fingerprint);
  assert.equal(active.state, 'active');
  assert.deepEqual(JSON.parse((await invoke('status')).stdout), active);

  const full = { ...minimal, executable: join(dir, 'unused.exe'), codexHome: join(dir, 'codex'),
    workspaceRoot: join(dir, 'workspaces'), stateDir: join(dir, 'state') };
  await configure(full);
  assert.equal((await invoke('fingerprint')).stdout.trim(), fingerprint);
  assert.deepEqual(JSON.parse((await invoke('status')).stdout), active);

  let shapeError;
  await configure({ ...minimal, stateDir: full.stateDir });
  await assert.rejects(invoke('fingerprint'), (error) => {
    shapeError = error.stderr;
    return error.code === 1 && error.stdout === '' && Boolean(shapeError);
  });
  await configure(minimal);
  for (const command of ['run', 'watch', 'provider-registration-status']) {
    await assert.rejects(invoke(command), { ...failure, stderr: shapeError });
  }
  await assert.rejects(invoke('workspace-config'), {
    ...failure, stderr: 'Workspace configuration unavailable: check the local Runner config JSON\n',
  });
  for (const invalid of [
    { ...minimal, unexpected: true },
    { ...minimal, workspaceBudgetBytes: 1024 },
    { ...full, executable: 'relative.exe' },
    { ...minimal, url: minimal.url.replace('https:', 'http:') },
    { ...minimal, certFile: minimal.keyFile },
  ]) {
    await configure(invalid);
    await assert.rejects(invoke('fingerprint'), failure);
  }
});

test('registered correction release and receipt survive restart over loopback mTLS', {
  skip: (!nativeCodex && (!opensslAvailable || !durableRoot || !fixtureGit)) &&
    'requires OpenSSL, native Git and a registered disposable root',
}, async (t) => {
  assert.ok(opensslAvailable && durableRoot && fixtureGit);
  assert.ok(isAbsolute(durableRoot));
  const dir = await mkdtemp(join(await realpath(durableRoot), 'correction-pilot-'));
  const path = join(dir, 'hub.sqlite');
  const outboxPath = join(dir, 'runner.sqlite');
  let now = Date.now();
  let advance = false;
  const clock = () => nativeCodex && !advance ? Date.now() : now;
  let hub = openHub(path, clock);
  let outbox = openOutbox(outboxPath);
  let server;
  t.after(async () => {
    if (server?.listening) await new Promise((resolve) => server.close(resolve));
    hub.close();
    outbox.close();
    await rm(dir, { recursive: true, force: true });
  });
  const checkout = join(dir, 'checkout');
  await mkdir(checkout);
  assert.ok(isAbsolute(fixtureGit));
  const git = async (...args) => (await promisify(execFile)(fixtureGit, ['-c', 'core.hooksPath=/dev/null', ...args], {
    cwd: checkout, env: { ...Object.fromEntries(Object.entries(process.env).filter(([key]) => /^(?:systemroot|windir|temp|tmp)$/iu.test(key))),
      GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_ALLOW_PROTOCOL: nativeCodex ? 'https' : '', GIT_TERMINAL_PROMPT: '0' },
  })).stdout.trim();
  await git('init', '--template=');
  await git('config', '--local', 'core.autocrlf', 'false');
  const file = nativeCodex ? 'integration-marker.txt' : 'marker.txt';
  const marker = join(checkout, file);
  const expected = Buffer.from('review-ready\noperator-supervised\n');
  const expectedSha256 = createHash('sha256').update(expected).digest('hex');
  if (nativeCodex) {
    await git('fetch', '--depth=1', '--no-tags', `https://github.com/${publicFixture}.git`, 'refs/pull/1/head');
    await git('checkout', '--detach', publicHead);
    assert.equal(await readFile(marker, 'utf8'), 'review-ready\n');
  } else {
    await writeFile(marker, 'review-ready\n');
    await git('add', '--', file);
    await git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', '-c', 'commit.gpgsign=false',
      'commit', '-m', 'Synthetic reviewed HEAD');
  }
  const headSha = await git('rev-parse', '--verify', 'HEAD');
  const repositoryId = nativeCodex ? '1486670186' : '123';
  const inspection = createSupervisedCorrection({ checkout, executable: fixtureGit, repositoryId, file, expectedSha256 });
  const tls = certificate();
  const runner = certificate();
  const another = certificate();
  let currentHead = null;
  let afterCheck;
  const observePublic = nativeCodex && createPublicCorrectionCheck(publicFixture);
  now = Date.now();
  const listen = async (enabled) => {
    server = createRunnerServer(hub, tls, { checkCorrection: enabled ? async (release) => {
      const matches = release.headSha === currentHead && (!observePublic || await observePublic(release));
      afterCheck?.();
      return matches;
    } : undefined });
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', resolve);
    });
    const endpoint = { url: `https://127.0.0.1:${server.address().port}`, ca: tls.cert };
    return (action, body, client = runner) => runnerRequest({ ...endpoint, ...client }, action, body);
  };
  let send = await listen(true);
  const fingerprint = new X509Certificate(runner.cert).fingerprint256;
  await send('join', { token: hub.invite('correction-runner').token });
  hub.approve('correction-runner', fingerprint);
  await send('join', { token: hub.invite('another-runner').token }, another);
  hub.approve('another-runner', new X509Certificate(another.cert).fingerprint256);

  const release = { runner: 'correction-runner', fingerprint, repoId: 'fixture', taskId: 'review-1',
    attemptId: `correction:${'a'.repeat(64)}`, repositoryId, prId: nativeCodex ? '5686533516' : '456', number: 1, headSha,
    file, expectedBytes: expected.length, expectedSha256, releasedAt: now, expiresAt: now + (nativeCodex ? 240000 : 10000) };
  const claim = { correctionProfile: CORRECTION_PROFILE };
  assert.equal(await send('claim', claim), null);
  assert.throws(() => hub.releaseCorrection('correction-work', release), { status: 403 });
  hub.approveGit(release.runner, fingerprint, release.repoId);
  assert.throws(() => hub.releaseCorrection('correction-work', { ...release, argv: [] }), { status: 400 });
  assert.throws(() => hub.releaseCorrection('correction-work', { ...release, file: '../marker.txt' }), { status: 400 });
  assert.throws(() => hub.releaseCorrection('correction-work', { ...release, expiresAt: now, releasedAt: now - 1 }), { status: 409 });
  assert.throws(() => hub.releaseCorrection('correction-work', { ...release,
    fingerprint: new X509Certificate(another.cert).fingerprint256 }), { status: 403 });
  hub.releaseCorrection('correction-work', release);
  assert.throws(() => hub.releaseCorrection('duplicate-work', release), { status: 409 });
  assert.equal(await send('claim'), null);
  assert.equal(await send('claim', claim, another), null);
  await assert.rejects(send('claim', { ...claim, path: 'marker.txt' }), { status: 400 });
  const task = await send('claim', claim);
  assert.deepEqual(task.release, release);
  assert.deepEqual(task.scope, gitScope('fixture'));
  const pair = { workId: task.workId, attemptId: task.attemptId };
  await assert.rejects(send('start', pair, another), { status: 404 });

  await new Promise((resolve) => server.close(resolve));
  hub.close();
  hub = openHub(path, clock);
  send = await listen(false);
  await assert.rejects(send('claim', claim), { status: 403 });
  await assert.rejects(send('start', pair), { status: 403 });
  await new Promise((resolve) => server.close(resolve));
  send = await listen(true);
  assert.deepEqual(await send('claim', claim), task);
  await assert.rejects(send('start', pair), { status: 409 });
  assert.equal(hub.inspect().tasks[0].startedAt, null);
  currentHead = headSha;
  assert.equal(await inspection.prepare({ headSha: '0'.repeat(40) }), null);
  let result;
  let completions = 0;
  const workerTemp = join(dir, 'worker-temp');
  if (nativeCodex) await mkdir(workerTemp);
  const native = nativeCodex && createRegisteredCorrection({
    workId: pair.workId, release, checkout, git: fixtureGit, codex: nativeCodex,
    codexHome: process.env.HUB_REGISTERED_CORRECTION_CODEX_HOME, temp: workerTemp,
    mxcConfirmed: process.env.HUB_REGISTERED_CORRECTION_MXC_CONFIRMED === '1',
    before: 'review-ready\n', after: expected.toString('utf8'),
  });
  const correction = {
    workId: pair.workId, release, prepare: native ? native.prepare : inspection.prepare,
    async complete(binding, preEdit, signal) {
      completions++;
      assert.equal(preEdit.preEditHeadSha, headSha);
      await assert.rejects(send('start', pair), { status: 409 });
      if (native) {
        result = await native.complete(binding, preEdit, signal);
        return result;
      }
      // Stand-in editor. Git and byte measurements run independently of the editor.
      await writeFile(marker, 'wrong bytes\n');
      assert.equal(await inspection.verify(binding, preEdit), null);
      await writeFile(marker, expected);
      const unexpected = join(checkout, 'extra.txt');
      await writeFile(unexpected, 'unexpected\n');
      assert.equal(await inspection.verify(binding, preEdit), null);
      await rm(unexpected);
      const measured = await inspection.verify(binding, preEdit);
      assert.ok(measured);
      await git('diff', '--check');
      result = { status: 'verified', headSha: measured.preEditHeadSha, changedPaths: measured.changedPaths,
        fileBytes: (await readFile(marker)).length, fileSha256: measured.fileSha256, diffSha256: measured.diffSha256 };
      return result;
    },
  };
  const noPilot = () => assert.fail('correction must not fall back to the arithmetic launcher');
  await assert.rejects(runOnce(send, outbox, noPilot, { clock, correction: { ...correction,
    release: { ...release, headSha: '0'.repeat(40) } } }), { status: 403 });
  assert.equal(hub.inspect().tasks[0].startedAt, null);
  await assert.rejects(runOnce(async (action, body) => {
    if (action !== 'result') return send(action, body);
    assert.equal(body.result.status, 'verified', 'edit must independently verify before accepting its result');
    assert.deepEqual(body.result, result);
    if (native) {
      await git('diff', '--check');
      t.diagnostic(`native checkout verified: HEAD ${result.headSha}; file SHA-256 ${result.fileSha256}; diff SHA-256 ${result.diffSha256}`);
    }
    await assert.rejects(send('result', body, another), { status: 404 });
    for (const bad of [{ headSha: '4'.repeat(40) }, { fileBytes: 1 }, { fileSha256: '4'.repeat(64) },
      { changedPaths: [release.file, 'other.txt'] }, { diffSha256: 'bad' }]) {
      await assert.rejects(send('result', { ...pair, result: { ...result, ...bad } }), { status: 409 });
    }
    await send(action, body);
    throw new Error('fixture lost the result acknowledgement');
  }, outbox, noPilot, { clock, correction }), /lost the result acknowledgement/);
  outbox.close();
  outbox = openOutbox(outboxPath);
  assert.deepEqual(await runOnce(send, outbox, noPilot, { clock, correction }), { state: 'idle', replayed: 1 });
  assert.equal(completions, 1);
  assert.deepEqual(hub.inspect().tasks[0].result, result);

  const expiring = { ...release, attemptId: `correction:${'b'.repeat(64)}` };
  hub.releaseCorrection('expiring-work', expiring);
  const expired = await send('claim', claim);
  afterCheck = () => { advance = true; now = expiring.expiresAt; };
  await assert.rejects(send('start', { workId: expired.workId, attemptId: expired.attemptId }), (error) => {
    assert.equal(error.receipt?.status, 'expired-unstarted');
    return true;
  });
  assert.equal(await send('claim', claim), null);

  const newAssignment = async (workId, digit) => {
    const releasedAt = clock();
    hub.releaseCorrection(workId, { ...release, attemptId: `correction:${digit.repeat(64)}`,
      releasedAt, expiresAt: releasedAt + 10000 });
    const task = await send('claim', claim);
    return { workId: task.workId, attemptId: task.attemptId };
  };
  const cancelled = await newAssignment('cancelled-work', 'c');
  afterCheck = () => hub.reconcile(release.runner, cancelled.workId, cancelled.attemptId,
    'not-started-confirmed', 'Operator cancelled before start');
  await assert.rejects(send('start', cancelled), { status: 409, message: 'Assignment reconciled' });
  assert.equal(hub.inspect().tasks.find(task => task.workId === cancelled.workId).startedAt, null);

  const uncertain = await newAssignment('uncertain-work', 'e');
  afterCheck = undefined;
  const uncertainClaim = await send('claim', claim);
  const neverLaunch = { workId: uncertain.workId, release: uncertainClaim.release,
    prepare: async () => ({}), complete: () => assert.fail('Lost start acknowledgement must never launch') };
  let starts = 0;
  const loseStart = async (action, body) => {
    const response = await send(action, body);
    if (action !== 'start') return response;
    starts++;
    throw new Error('Lost start acknowledgement');
  };
  await assert.rejects(runOnce(loseStart, outbox, noPilot, { clock, correction: neverLaunch }),
    { startUncertain: uncertain.workId });
  outbox.close();
  outbox = openOutbox(outboxPath);
  assert.deepEqual(await runOnce(loseStart, outbox, noPilot, { clock, correction: neverLaunch }),
    { state: 'start-uncertain', workId: uncertain.workId });
  assert.equal(starts, 1);
  hub.reconcile(release.runner, uncertain.workId, uncertain.attemptId, 'stopped-confirmed', 'No worker launched');

  const revoked = await newAssignment('revoked-work', 'd');
  afterCheck = () => hub.revoke(release.runner);
  await assert.rejects(send('start', revoked), { status: 403 });
  assert.equal(hub.inspect().tasks.find(task => task.workId === revoked.workId).startedAt, null);
});

test('Git profile crosses the certificate-authenticated transport with scoped metadata', {
  skip: !opensslAvailable && 'OpenSSL is required for ephemeral TLS certificates',
}, async (t) => {
  const hub = openHub(':memory:');
  const outbox = openOutbox(':memory:');
  const tls = certificate();
  const runner = certificate();
  const server = createRunnerServer(hub, tls);
  const agent = memoryAgent(server);
  t.after(() => { agent.destroy(); outbox.close(); hub.close(); });
  const config = { url: 'https://127.0.0.1:48443', ca: tls.cert };
  const send = (action, body) => runnerRequest({ ...config, ...runner }, action, body, agent);
  const fingerprint = new X509Certificate(runner.cert).fingerprint256;
  await send('join', { token: hub.invite('git-runner').token });
  hub.approve('git-runner', fingerprint);
  hub.approveGit('git-runner', fingerprint, 'fixture');
  const expectedSha = 'a'.repeat(40);
  hub.dispatchGit('git-runner', 'git-work', 'fixture', expectedSha);
  assert.equal(await send('claim'), null);
  await assert.rejects(send('claim', { gitProfile: GIT_PROFILE, argv: [] }), { status: 400 });
  await assert.rejects(send('claim', { gitProfile: GIT_PROFILE, reviewProfile: REVIEW_PROFILE }), { status: 400 });
  await assert.rejects(runnerRequest({ ...config, ...certificate() }, 'claim', { gitProfile: GIT_PROFILE }, agent), { status: 403 });
  const result = { status: 'error', code: 'local-grant-missing' };
  const outcome = await runOnce(send, outbox, () => assert.fail('Codex invoked'), {
    launchGit: async (task) => {
      assert.deepEqual(task.scope, gitScope('fixture'));
      assert.equal(task.expectedSha, expectedSha);
      return result;
    },
  });
  assert.deepEqual(outcome, { state: 'returned', workId: 'git-work', result });
  assert.deepEqual(hub.inspect().tasks[0].result, result);
});

test('pilot profile passes only bounded synthetic data through stdin', () => {
  for (const input of ['1, 2\n', '1, 2; whoami', '秘密', '1, 2, '.repeat(1000), '001, 1']) {
    assert.throws(() => sumBrief(input));
  }
  const config = { executable: process.execPath, codexHome: 'isolated-codex-home' };
  const env = { PATH: 'system-path', RUNNER_SECRET: 'secret', OPENAI_API_KEY: 'key', NODE_OPTIONS: 'ignored' };
  const invocation = codexInvocation(config, 'disposable-job', { profile: PROFILE, brief: briefA }, env);
  assert.equal(invocation.executable, config.executable);
  assert.equal(invocation.options.cwd, 'disposable-job');
  assert.equal(invocation.options.shell, false);
  assert.deepEqual(invocation.options.env, {
    PATH: 'system-path', CODEX_HOME: config.codexHome, TEMP: 'disposable-job', TMP: 'disposable-job', RUST_LOG: 'error',
  });
  assert.deepEqual(invocation.args.slice(0, 11),
    ['-a', 'never', 'exec', '-s', 'workspace-write', '--ephemeral', '--skip-git-repo-check', '-m', 'gpt-6.2-sol', '-c', 'windows.sandbox="mxc"']);
  assert.match(invocation.input, /17, 25/);
  assert.equal(invocation.args.includes(briefA), false);
  assert.equal(invocation.args.at(-1), '-');
  assert.throws(() => codexInvocation(config, 'job', { profile: 'other', brief: briefA }));
  const output = (text) => JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text } });
  assert.deepEqual(parseOutput(output('42'), briefA), result(42));
  assert.deepEqual(parseOutput(output('43'), briefA), { status: 'invalid-output' });
});

test('separate pilot CLI entry points reject unsupported arguments', () => {
  for (const file of ['hub.mjs', 'cli.mjs']) {
    const entry = fileURLToPath(new URL(file, import.meta.url));
    const flags = file === 'cli.mjs' ? ['--no-experimental-strip-types'] : [];
    const help = spawnSync(process.execPath, [...flags, entry, '--help'], { encoding: 'utf8' });
    assert.equal(help.status, 0, help.stderr);
    assert.match(help.stdout, /Pilot only/);
    const unknown = spawnSync(process.execPath, [entry, 'relative-path', 'unexpected'], { encoding: 'utf8' });
    assert.equal(unknown.status, 1, unknown.stderr);
    assert.match(unknown.stderr, /Pilot only/);
  }
});

for (const durable of [false, true]) {
  test(`Antigravity response fixture crosses the Runner protocol (${durable ? 'SQLite restart' : 'in memory'})`, {
    skip: (!opensslAvailable && 'OpenSSL is required for ephemeral TLS certificates') ||
      (durable && !durableRoot && 'set HUB_PILOT_TEST_ROOT to a registered disposable root'),
  }, async (t) => {
    let dir;
    let hub;
    let outbox;
    let agent;
    const close = () => {
      agent?.destroy();
      hub?.close();
      hub = undefined;
      outbox?.close();
      outbox = undefined;
    };
    t.after(async () => {
      close();
      if (dir) await rm(dir, { recursive: true, force: true });
    });
    if (durable) {
      assert.ok(isAbsolute(durableRoot));
      dir = await mkdtemp(join(await realpath(durableRoot), 'antigravity-protocol-'));
    }
    const hubPath = dir ? join(dir, 'hub.sqlite') : ':memory:';
    const outboxPath = dir ? join(dir, 'runner.sqlite') : ':memory:';
    hub = openHub(hubPath);
    outbox = openOutbox(outboxPath);
    const tls = certificate();
    const runner = certificate();
    agent = memoryAgent(createRunnerServer(hub, tls));
    const config = { url: 'https://127.0.0.1:48443', ca: tls.cert, ...runner };
    const request = (action, body) => runnerRequest(config, action, body, agent);

    // The documented headless JSON envelope is a fixture at the launch seam.
    // Only the fixed arithmetic answer is mapped into the existing pilot contract.
    const stdout = '{"conversation_id":"synthetic","status":"SUCCESS","response":"42","num_turns":1}';
    const workId = 'antigravity-protocol-fixture';
    const launch = t.mock.fn(async (task) => {
      assert.equal(task.workId, workId);
      assert.equal(task.profile, PROFILE);
      assert.equal(task.brief, briefA);
      const response = JSON.parse(stdout);
      assert.equal(response.status, 'SUCCESS');
      return result(Number(response.response));
    });

    await request('join', { token: hub.invite('llm-01').token });
    await assert.rejects(runOnce(request, outbox, launch), { status: 403 });
    assert.equal(launch.mock.callCount(), 0);
    hub.approve('llm-01', new X509Certificate(runner.cert).fingerprint256);
    hub.dispatch('llm-01', workId, briefA);
    const assigned = await request('claim');
    const address = { workId, attemptId: assigned.attemptId };
    const envelope = { ...address, result: result(42) };
    await assert.rejects(request('result', envelope), { status: 409 });
    let originalReceipt;
    await assert.rejects(runOnce(async (action, body) => {
      const reply = await request(action, body);
      if (action === 'result') {
        originalReceipt = reply;
        throw new Error('synthetic lost result receipt');
      }
      return reply;
    }, outbox, launch), /synthetic lost result receipt/);
    assert.equal(launch.mock.callCount(), 1);
    assert.deepEqual(outbox.pending(), [envelope]);
    assert.deepEqual(originalReceipt, { ...address, completedAt: hub.inspect().tasks[0].completedAt });
    assert.ok(Number.isSafeInteger(originalReceipt.completedAt));

    if (durable) {
      close();
      hub = openHub(hubPath);
      outbox = openOutbox(outboxPath);
      agent = memoryAgent(createRunnerServer(hub, tls));
      assert.deepEqual(outbox.pending(), [envelope]);
      assert.equal(outbox.hasStart(address.attemptId), true);
    }
    assert.deepEqual(await runOnce(async (action, body) => {
      const reply = await request(action, body);
      if (action === 'result') assert.deepEqual(reply, originalReceipt);
      return reply;
    }, outbox, launch), { state: 'idle', replayed: 1 });
    assert.equal(launch.mock.callCount(), 1);
    assert.deepEqual(outbox.pending(), []);
    assert.equal(outbox.hasStart(address.attemptId), false);
    assert.deepEqual(hub.inspect().tasks[0].result, result(42));
  });
}

function assertAntigravityResponse(proc) {
  assert.ok(!proc.error && proc.signal === null && proc.status === 0, 'Antigravity process did not exit successfully');
  assert.ok(proc.stderr === '', 'Antigravity wrote diagnostics');
  let events;
  try {
    events = proc.stdout.trim().split(/\r?\n/u).map(line => JSON.parse(line));
  } catch {
    assert.fail('Expected a headless Antigravity NDJSON stream');
  }
  const [first] = events;
  const last = events.at(-1);
  assert.ok(first?.event === 'init' && first.init && last?.event === 'result', 'Expected init and terminal result');
  for (const event of events.slice(1, -1)) {
    const step = event?.step_update;
    assert.ok(event?.event === 'step_update'
      && ['user_input', 'agent_response', 'checkpoint'].includes(step?.step_type)
      && step.tool_name == null && step.tool_info == null && step.subagent_info == null,
    'Unexpected or tool-related Antigravity event');
  }
  const reply = last.result;
  assert.ok(reply?.status === 'SUCCESS' && reply.num_turns === 1 && !reply.error
    && typeof reply.response === 'string' && reply.response.trim() === '42',
  'Expected one successful Antigravity turn with answer 42');
  return result(42);
}

test('Antigravity live acceptance validates only one clean synthetic response', () => {
  const init = { event: 'init', init: { tools: ['run_command'] } };
  const answer = { event: 'result', result: { status: 'SUCCESS', num_turns: 1, response: '42\n' } };
  const proc = (...events) => ({ status: 0, signal: null, stderr: '', stdout: events.map(event => JSON.stringify(event)).join('\n') });
  assert.deepEqual(assertAntigravityResponse(proc(init, answer)), result(42));
  assert.throws(() => assertAntigravityResponse(proc(init, {
    event: 'step_update', step_update: { step_type: 'tool', tool_name: 'synthetic' },
  }, answer)), /tool-related/);
  assert.throws(() => assertAntigravityResponse(proc(init, answer, answer)), /tool-related/);
  assert.throws(() => assertAntigravityResponse({ ...proc(init, answer), stderr: 'synthetic diagnostic' }), /diagnostics/);
  assert.throws(() => assertAntigravityResponse(proc(init, {
    ...answer, result: { ...answer.result, num_turns: 2 },
  })), /one successful/);
});

test('Antigravity supervised Windows account smoke through loopback mTLS', {
  skip: process.env.HUB_AGY_LIVE_ACCEPTANCE !== '1' ? 'set HUB_AGY_LIVE_ACCEPTANCE=1 to opt in'
    : process.platform !== 'win32' && 'requires Windows',
}, async (t) => {
  assert.ok(opensslAvailable, 'OpenSSL is required for ephemeral mTLS certificates');
  const root = localPath(durableRoot);
  const rootIdentity = identity(inspect(root, 'isDirectory'));
  const marker = join(root, '.codex-task-owner.json');
  inspect(marker, 'isFile');
  const owner = JSON.parse(await readFile(marker, 'utf8'));
  assert.ok(owner.Version === 1 && owner.TempRoot === root && owner.TaskId === basename(root)
    && /^[a-f0-9-]{36}$/u.test(owner.TaskId), 'Expected a registered disposable root');

  const source = localPath(process.env.HUB_AGY_1_5_25_EXE);
  const sha512 = process.env.HUB_AGY_1_5_25_SHA512;
  assert.ok(basename(source).toLowerCase() === 'agy.exe' && /^[a-f0-9]{128}$/iu.test(sha512),
    'Expected agy.exe and the trusted Windows v1.5.25 release SHA-512');
  const sourceVersion = version(inspect(source, 'isFile'));
  const dir = await mkdtemp(join(root, 'antigravity-live-'));
  const dirIdentity = identity(inspect(dir, 'isDirectory'));
  let hub;
  let outbox;
  let server;
  function closeDatabases() {
    hub?.close();
    hub = undefined;
    outbox?.close();
    outbox = undefined;
  }
  t.after(async () => {
    if (server?.listening) await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    closeDatabases();
    assert.ok(identity(inspect(root, 'isDirectory')) === rootIdentity
      && identity(inspect(dir, 'isDirectory')) === dirIdentity, 'Disposable directory identity changed');
    await rm(dir, { recursive: true });
  });

  // Stage only the verified release bytes. No adjacent files from the installed CLI are used.
  const executable = join(dir, 'agy.exe');
  await copyFile(source, executable, constants.COPYFILE_EXCL);
  assert.ok(version(inspect(source, 'isFile')) === sourceVersion, 'Configured Antigravity executable changed during staging');
  const executableVersion = version(inspect(executable, 'isFile'));
  const hash = createHash('sha512');
  for await (const chunk of createReadStream(executable)) hash.update(chunk);
  assert.ok(hash.digest('hex') === sha512.toLowerCase(), 'Antigravity executable does not match the release digest');

  const cwd = join(dir, 'checkout');
  const systemRoot = localPath(process.env.SystemRoot);
  const env = { SystemRoot: systemRoot, WINDIR: systemRoot, PATH: join(systemRoot, 'System32') };
  for (const [folder, names] of [
    ['home', ['HOME', 'USERPROFILE']], ['appdata', ['APPDATA']], ['localappdata', ['LOCALAPPDATA']],
    ['xdg-config', ['XDG_CONFIG_HOME']], ['xdg-data', ['XDG_DATA_HOME']], ['xdg-cache', ['XDG_CACHE_HOME']],
    ['xdg-state', ['XDG_STATE_HOME']], ['xdg-runtime', ['XDG_RUNTIME_DIR']], ['temp', ['TEMP', 'TMP', 'TMPDIR']],
  ]) {
    const path = join(dir, folder);
    await mkdir(path);
    for (const name of names) env[name] = path;
  }
  await mkdir(cwd);
  const settings = {
    agentMode: '', toolPermission: 'strict', allowNonWorkspaceAccess: false,
    permissions: { allow: [], ask: [], deny: [
      'command(*)', 'unsandboxed(*)', 'mcp(*)', 'read_file(*)', 'write_file(*)',
      'read_url(*)', 'execute_url(*)', 'download_url(*)',
    ] },
  };
  const args = ['--settings', JSON.stringify(settings), '--sandbox', '--disable-slash-commands',
    '--print-timeout', '25s', '--output-format', 'stream-json', '--print',
    'Calculate 17 plus 25. Reply with only the number, no punctuation. Do not use tools.'];

  const hubPath = join(dir, 'hub.sqlite');
  const outboxPath = join(dir, 'runner.sqlite');
  hub = openHub(hubPath);
  outbox = openOutbox(outboxPath);
  const tls = certificate();
  const runner = certificate();
  server = createRunnerServer(hub, tls);
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const config = { url: `https://127.0.0.1:${server.address().port}`, ca: tls.cert, ...runner };
  let receipt;
  const request = async (action, body) => {
    const reply = await runnerRequest(config, action, body);
    if (action === 'result') receipt = reply;
    return reply;
  };
  await request('join', { token: hub.invite('llm-01').token });
  hub.approve('llm-01', new X509Certificate(runner.cert).fingerprint256);
  const workId = 'antigravity-supervised-smoke';
  hub.dispatch('llm-01', workId, briefA);
  const launch = t.mock.fn(task => {
    assert.equal(task.workId, workId);
    assert.equal(task.profile, PROFILE);
    assert.equal(task.brief, briefA);
    assert.ok(version(inspect(executable, 'isFile')) === executableVersion, 'Staged Antigravity executable changed');
    return assertAntigravityResponse(spawnSync(executable, args, {
      cwd, env, encoding: 'utf8', shell: false, windowsHide: true,
      timeout: 35_000, maxBuffer: 256 * 1024, stdio: ['ignore', 'pipe', 'pipe'],
    }));
  });
  assert.deepEqual(await runOnce(request, outbox, launch), { state: 'returned', workId, result: result(42) });
  assert.equal(launch.mock.callCount(), 1);
  assert.deepEqual(outbox.pending(), []);
  assert.equal(outbox.hasStart(receipt.attemptId), false);
  await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  closeDatabases();
  hub = openHub(hubPath);
  outbox = openOutbox(outboxPath);
  const [stored] = hub.inspect().tasks;
  assert.deepEqual({ workId: stored.workId, attemptId: stored.attemptId, completedAt: stored.completedAt }, receipt);
  assert.deepEqual(stored.result, result(42));
  assert.deepEqual(outbox.pending(), []);
});

test('pilot HTTPS flow pairs two independent workers and restricts both to their assignment', {
  skip: !opensslAvailable && 'OpenSSL is required for ephemeral TLS certificates',
}, async (t) => {
  let scheduleClock;
  const hub = openHub(':memory:', () => scheduleClock ?? Date.now());
  t.after(() => hub.close());
  const tls = certificate();
  const server = createRunnerServer(hub, tls);
  const agent = memoryAgent(server);
  t.after(() => agent.destroy());
  const config = { url: 'https://127.0.0.1:48443', ca: tls.cert };
  const client = (credentials) => (path, body) => runnerRequest({ ...config, ...credentials }, path, body, agent);
  const certA = certificate();
  const certB = certificate();
  const a = client(certA);
  const b = client(certB);
  const anonymous = client({});
  const invitationA = hub.invite('llm-01');
  const invitationB = hub.invite('ws-01');
  await assert.rejects(client({ ...certA, ca: certB.cert })('status'));
  await assert.rejects(anonymous('claim'), { status: 401 });
  await assert.rejects(a('claim'), { status: 403 });
  const pending = await a('join', { token: invitationA.token });
  assert.equal(pending.state, 'pending');
  assert.deepEqual(await a('join', { token: invitationA.token }), pending);
  await assert.rejects(b('join', { token: invitationA.token }), { status: 403 });
  await assert.rejects(a('claim'), { status: 403 });
  await b('join', { token: invitationB.token });
  assert.throws(() => hub.approve('llm-01', new X509Certificate(certB.cert).fingerprint256), { status: 409 });
  hub.approve('llm-01', new X509Certificate(certA.cert).fingerprint256);
  hub.approve('ws-01', new X509Certificate(certB.cert).fingerprint256);
  hub.dispatch('llm-01', 'sum-a', briefA);
  hub.dispatch('ws-01', 'sum-b', briefB);
  const [assignedA, assignedB] = await Promise.all([a('claim'), b('claim')]);
  assert.equal(assignedA.workId, 'sum-a');
  assert.equal(assignedB.workId, 'sum-b');
  assert.deepEqual(await a('claim'), assignedA);
  const addressA = { workId: 'sum-a', attemptId: assignedA.attemptId };
  await assert.rejects(a('result', { ...addressA, result: result(42) }), { status: 409 });
  await assert.rejects(b('start', addressA), { status: 404 });
  await assert.rejects(b('result', { ...addressA, result: result(42) }), { status: 404 });
  const aOutbox = openOutbox(':memory:');
  const bOutbox = openOutbox(':memory:');
  t.after(() => { aOutbox.close(); bOutbox.close(); });
  const launch = async ({ brief }) => brief === briefA ? result(42) : result(100);
  // The Hub receives the first result but the Runner loses the acknowledgement.
  const lossyA = async (action, body) => {
    const reply = await a(action, body);
    if (action === 'result') throw new Error('synthetic lost acknowledgement');
    return reply;
  };
  await assert.rejects(runOnce(lossyA, aOutbox, launch), /lost acknowledgement/);
  await runOnce(b, bOutbox, launch);
  await runOnce(a, aOutbox, () => assert.fail('duplicate launch'));
  assert.deepEqual(hub.inspect().tasks.map(task => task.result), [result(42), result(100)]);
  await assert.rejects(a('result', { ...addressA, result: result(43) }), { status: 409 });
  hub.approveReview('llm-01', new X509Certificate(certA.cert).fingerprint256);
  const snapshot = reviewSnapshot('\\'.repeat(MAX_TEXT_BYTES));
  hub.dispatchReview('llm-01', 'review-a', snapshot);
  assert.equal(await a('claim'), null);
  assert.equal(await b('claim', { reviewProfile: REVIEW_PROFILE }), null);
  await assert.rejects(a('claim', { reviewProfile: 'arbitrary' }), { status: 400 });
  const review = await a('claim', { reviewProfile: REVIEW_PROFILE });
  assert.deepEqual(review.snapshot, snapshot);
  const reviewAddress = { workId: review.workId, attemptId: review.attemptId };
  await assert.rejects(b('start', reviewAddress), { status: 404 });
  await a('start', reviewAddress);
  await assert.rejects(a('result', { ...reviewAddress, result: { status: 'completed', answer: 42 } }), { status: 400 });
  await a('result', { ...reviewAddress, result: { status: 'completed', findings: [] } });
  hub.dispatch('llm-01', 'start-retry', briefA);
  const uncertain = async (action, body) => {
    const reply = await a(action, body);
    if (action === 'start') throw new Error('synthetic lost start acknowledgement');
    return reply;
  };
  await assert.rejects(runOnce(uncertain, aOutbox, () => assert.fail('missing launch permit')), /lost start acknowledgement/);
  assert.deepEqual(await runOnce(a, aOutbox, () => assert.fail('duplicate launch')), {
    state: 'start-uncertain', workId: 'start-retry',
  });
  const old = hub.inspect().tasks.find(({ workId }) => workId === 'start-retry');
  const address = { workId: old.workId, attemptId: old.attemptId };
  await assert.rejects(a('reconcile', { ...address, disposition: 'stopped-confirmed' }), { status: 404 });
  hub.reconcile(old.runner, old.workId, old.attemptId, 'stopped-confirmed', 'Synthetic worker exit verified');
  await assert.rejects(a('start', address), { status: 409 });
  const envelope = { ...address, result: result(42) };
  await assert.rejects(b('result', envelope), (error) => error.status === 404 && error.receipt === undefined);
  await assert.rejects(a('result', envelope), {
    status: 409, receipt: { ...address, status: 'reconciled', disposition: 'stopped-confirmed',
      reconciledAt: hub.inspect().tasks.find(({ workId }) => workId === old.workId).reconciliation.reconciledAt },
  });
  aOutbox.save(envelope);
  for (const error of [
    Object.assign(new Error('unauthorized'), { status: 403 }),
    Object.assign(new Error('generic conflict'), { status: 409 }),
    Object.assign(new Error('wrong receipt'), { status: 409, receipt: {
      ...address, attemptId: assignedA.attemptId, status: 'reconciled', disposition: 'stopped-confirmed', reconciledAt: 1,
    } }),
  ]) {
    await assert.rejects(runOnce(async () => { throw error; }, aOutbox, () => assert.fail('unexpected launch')), error);
    assert.deepEqual(aOutbox.pending(), [envelope]);
  }
  hub.dispatch('llm-01', 'fresh-work', briefA);
  assert.deepEqual(await runOnce(a, aOutbox, (task) => {
    assert.equal(task.workId, 'fresh-work');
    return result(42);
  }), { state: 'returned', workId: 'fresh-work', result: result(42) });
  assert.deepEqual(aOutbox.pending(), []);
  scheduleClock = Date.now();
  const due = new Date(scheduleClock).toISOString();
  hub.createSchedule('tls-sum', 'llm-01', due, '60');
  const [scheduled] = hub.tickSchedules();
  assert.equal(scheduled.dueMs, Date.parse(due));
  assert.equal(await b('claim'), null);
  assert.deepEqual(await runOnce(a, aOutbox, launch), {
    state: 'returned', workId: scheduled.workId, result: result(42),
  });
  assert.deepEqual(hub.tickSchedules(), []);
  scheduleClock += 60_000;
  const [next] = hub.tickSchedules();
  const nextTask = await a('claim');
  const nextAddress = { workId: next.workId, attemptId: nextTask.attemptId };
  const expired = await runOnce((action, body) => {
    if (action === 'start') scheduleClock = next.latestStartMs + 1;
    return a(action, body);
  }, aOutbox, () => assert.fail('expired assignment must never launch'));
  assert.deepEqual(expired, { state: 'expired-unstarted', workId: next.workId });
  await assert.rejects(a('start', nextAddress), { status: 409, receipt: {
    ...nextAddress, status: 'expired-unstarted', expiredAtMs: scheduleClock,
  } });
  await assert.rejects(b('start', nextAddress), { status: 404 });
  await assert.rejects(a('schedule-list'), { status: 404 });
  hub.revoke('llm-01');
  await assert.rejects(a('status'), { status: 403 });
  await assert.rejects(a('result', { ...addressA, result: result(42) }), { status: 403 });
  assert.equal((await b('status')).state, 'active');
});

test('a start request lost before recording stays uncertain until exact local reconciliation', async (t) => {
  const hub = openHub(':memory:');
  const outbox = openOutbox(':memory:');
  t.after(() => { outbox.close(); hub.close(); });
  const identity = enroll(hub, Date.now());
  hub.dispatch('llm-01', 'lost-request', briefA);
  const request = async (action) => {
    assert.equal(action, 'claim', 'start request must never be retried');
    return hub.claim(identity);
  };
  await assert.rejects(runOnce(async (action) => {
    if (action === 'start') throw new Error('lost start request');
    return request(action);
  }, outbox, () => assert.fail('unexpected launch')), { startUncertain: 'lost-request' });
  assert.deepEqual(await runOnce(request, outbox, () => assert.fail('unexpected launch')),
    { state: 'start-uncertain', workId: 'lost-request' });
  const [old] = hub.inspect().tasks;
  assert.equal(old.startedAt, null);
  assert.throws(() => hub.dispatch(old.runner, 'new-request', briefA), { status: 409 });
  assert.throws(() => hub.reconcile('ws-01', old.workId, old.attemptId, 'not-started-confirmed', 'fixture'), { status: 404 });
  assert.throws(() => hub.reconcile(old.runner, old.workId, 'wrong-attempt', 'not-started-confirmed', 'fixture'), { status: 404 });
  assert.throws(() => hub.reconcile(old.runner, old.workId, old.attemptId, 'timeout', 'fixture'), { status: 400 });
  assert.throws(() => hub.reconcile(old.runner, old.workId, old.attemptId, 'not-started-confirmed', '  '), { status: 400 });
  const close = (reason) => hub.reconcile(old.runner, old.workId, old.attemptId, 'not-started-confirmed', reason);
  const first = close('Verified worker was never launched');
  assert.deepEqual(close('Repeated confirmation'), first);
  assert.deepEqual(hub.inspect().tasks[0], { ...old, reconciliation: {
    status: 'reconciled', disposition: first.disposition, reason: first.reason, reconciledAt: first.reconciledAt,
  } });
  hub.dispatch(old.runner, old.workId, briefA);
  assert.equal(await request('claim'), null);
  hub.dispatch(old.runner, 'new-request', briefA);
  assert.throws(() => hub.start(identity, old.workId, old.attemptId), { status: 409 });
  const task = await request('claim');
  assert.equal(task.workId, 'new-request');
  assert.notEqual(task.attemptId, old.attemptId);
});

function enroll(hub, time) {
  const identity = { fingerprint: 'AA', validFrom: time - 1000, validTo: time + 86400000 };
  const invitation = hub.invite('llm-01');
  hub.join(identity, invitation.token);
  hub.approve('llm-01', identity.fingerprint);
  return identity;
}

test('pilot invitation and approval expire, and dispatch is scoped and idempotent', () => {
  let now = Date.now();
  const hub = openHub(':memory:', () => now);
  try {
    const identity = enroll(hub, now);
    hub.dispatch('llm-01', 'sum-a', briefA);
    hub.dispatch('llm-01', 'sum-a', briefA);
    assert.throws(() => hub.dispatch('llm-01', 'sum-a', briefB), { status: 409 });
    assert.throws(() => hub.dispatch('llm-01', 'sum-b', briefB), { status: 409 });
    const invite = hub.invite('ws-01');
    const lateInvite = hub.invite('late');
    const second = { ...identity, fingerprint: 'BB' };
    hub.join(second, invite.token);
    now = invite.expiresAt;
    assert.throws(() => hub.approve('ws-01', second.fingerprint), { status: 409 });
    assert.throws(() => hub.join({ ...second, fingerprint: 'CC' }, lateInvite.token), { status: 403 });
    assert.throws(() => hub.dispatch('ws-01', 'sum-b', briefB), { status: 403 });
  } finally {
    hub.close();
  }
});

test('pilot SQLite restart keeps a lost start receipt and never launches twice', { skip: !durableRoot && 'set HUB_PILOT_TEST_ROOT to a registered disposable root' }, async () => {
  assert.equal(isAbsolute(durableRoot), true, 'Test root must be absolute');
  const root = await realpath(durableRoot);
  const dir = await mkdtemp(join(root, 'runner-restart-'));
  const hubFile = join(dir, 'hub.sqlite');
  const runnerFile = join(dir, 'runner.sqlite');
  const entry = fileURLToPath(new URL('hub.mjs', import.meta.url));
  const manage = (...args) => {
    const proc = spawnSync(process.execPath, [entry, hubFile, ...args], { encoding: 'utf8' });
    assert.equal(proc.status, 0, proc.stderr);
    return JSON.parse(proc.stdout);
  };
  let hub;
  let outbox;
  try {
    assert.deepEqual(manage('init'), { state: 'initialized' });
    hub = openHub(hubFile);
    outbox = openOutbox(runnerFile);
    const identity = enroll(hub, Date.now());
    const other = { ...identity, fingerprint: 'BB' };
    hub.join(other, hub.invite('ws-01').token);
    hub.approve('ws-01', other.fingerprint);
    manage('dispatch', 'llm-01', 'sum-a', '17, 25');
    manage('dispatch', 'ws-01', 'sum-b', '101, -9, 8');
    const send = (peer) => async (action, body) => hub[action](peer, ...(action === 'claim' ? [] :
      action === 'start' ? [body.workId, body.attemptId] : [body.workId, body.attemptId, body.result]));
    const request = send(identity);
    await assert.rejects(runOnce(async (action, body) => {
      const reply = await request(action, body);
      if (action === 'start') throw new Error('lost start response');
      return reply;
    }, outbox, () => assert.fail('launch must wait for start acknowledgement')), /lost start response/);
    await assert.rejects(runOnce(async (action, body) => {
      if (action === 'result') throw new Error('lost result submission');
      return send(other)(action, body);
    }, outbox, async () => result(100)), /lost result submission/);
    hub.close();
    outbox.close();
    hub = outbox = undefined;
    // Exercise migration with a pre-existing assignment and a pending outbox envelope.
    const legacy = new DatabaseSync(hubFile);
    try {
      legacy.exec(`DROP INDEX one_open_task_per_runner;
        ALTER TABLE tasks DROP COLUMN reconciliation;
        CREATE UNIQUE INDEX one_open_task_per_runner ON tasks(runner) WHERE result IS NULL;`);
    } finally {
      legacy.close();
    }
    hub = openHub(hubFile);
    outbox = openOutbox(runnerFile);
    assert.deepEqual(await runOnce(send(other), outbox, () => assert.fail('duplicate launch')), { state: 'idle', replayed: 1 });
    assert.deepEqual(await runOnce(request, outbox, () => assert.fail('duplicate launch')), { state: 'start-uncertain', workId: 'sum-a' });
    assert.deepEqual(manage('inspect').tasks[1].result, result(100));
    assert.throws(() => hub.dispatch('llm-01', 'sum-new', briefB), { status: 409 });
    const [old, completed] = manage('inspect').tasks;
    assert.throws(() => hub.reconcile(completed.runner, completed.workId, completed.attemptId,
      'stopped-confirmed', 'fixture'), { status: 409 });
    const args = ['reconcile', old.runner, old.workId, old.attemptId, 'not-started-confirmed'];
    const exec = promisify(execFile);
    const receipts = await Promise.all(['Verified worker never launched (A)', 'Verified worker never launched (B)']
      .map(async (reason) => JSON.parse((await exec(process.execPath, [entry, hubFile, ...args, reason])).stdout)));
    assert.deepEqual(receipts[0], receipts[1]);
    assert.ok(['Verified worker never launched (A)', 'Verified worker never launched (B)'].includes(receipts[0].reason));
    assert.ok(Number.isSafeInteger(receipts[0].reconciledAt));
    assert.deepEqual(manage(...args, 'Repeated confirmation'), receipts[0]);
    assert.throws(() => hub.reconcile(old.runner, old.workId, old.attemptId, 'stopped-confirmed', 'fixture'), { status: 409 });
    const [closed] = manage('inspect').tasks;
    assert.deepEqual(closed, { ...old, reconciliation: {
      status: 'reconciled', disposition: receipts[0].disposition, reason: receipts[0].reason, reconciledAt: receipts[0].reconciledAt,
    } });
    manage('dispatch', 'llm-01', 'sum-new', '101, -9, 8');
    assert.deepEqual(await runOnce(request, outbox, (task) => {
      assert.equal(task.workId, 'sum-new');
      return result(100);
    }), { state: 'returned', workId: 'sum-new', result: result(100) });
    manage('dispatch', 'llm-01', 'sum-pending', '17, 25');
    await assert.rejects(runOnce(async (action, body) => {
      if (action === 'result') throw new Error('result still pending');
      return request(action, body);
    }, outbox, async () => result(42)), /result still pending/);
    const [pending] = outbox.pending();
    manage('reconcile', old.runner, pending.workId, pending.attemptId, 'stopped-confirmed', 'Worker exit verified');
    outbox.close();
    outbox = undefined;
    outbox = openOutbox(runnerFile);
    assert.deepEqual(outbox.pending(), [pending]);
    assert.deepEqual(await runOnce(request, outbox, () => assert.fail('closed assignment must not launch')),
      { state: 'idle', replayed: 1 });
    assert.deepEqual(outbox.pending(), []);
  } finally {
    hub?.close();
    outbox?.close();
    const owned = await realpath(dir);
    assert.equal(owned, dir);
    assert.equal(dirname(owned), root);
    await rm(owned, { recursive: true });
  }
});
