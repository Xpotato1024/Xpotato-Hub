import assert from 'node:assert/strict';
import { execFile, spawn, spawnSync } from 'node:child_process';
import { createHash, X509Certificate } from 'node:crypto';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { dirname, isAbsolute, join } from 'node:path';
import { tmpdir } from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import { Duplex, Readable } from 'node:stream';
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
import { createServer } from '../local-hub/server.mjs';
import { createReviewIntake, initReviewIntake } from '../local-hub/review-intake.mjs';
import { createSupervisedCorrection } from '../local-hub/supervised-correction.mjs';

const briefA = sumBrief('17, 25');
const briefB = sumBrief('101, -9, 8');
const result = (answer) => ({ status: 'completed', answer });
const durableRoot = process.env.HUB_PILOT_TEST_ROOT;

const gitOpenSsl = 'C:\\Program Files\\Git\\mingw64\\bin\\openssl.exe';
const openssl = process.env.HUB_PILOT_OPENSSL || (existsSync(gitOpenSsl) ? gitOpenSsl : 'openssl');
const opensslAvailable = spawnSync(openssl, ['version'], { stdio: 'ignore' }).status === 0;
const fixtureGit = process.env.HUB_GIT_TEST_EXE;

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

test('Local Hub schedules host-memory work completed by the Runner CLI over loopback mTLS', {
  skip: !opensslAvailable && 'OpenSSL is required for ephemeral TLS certificates',
}, async () => {
  const fixtureParent = await realpath(tmpdir());
  const root = await mkdtemp(join(fixtureParent, 'hub-host-memory-'));
  const caPath = join(root, 'ca.pem');
  const serverKeyPath = join(root, 'hub-key.pem');
  const database = join(root, 'hub.sqlite');
  const agent = new Agent({ maxCachedSessions: 0 });
  let hub;
  let management;
  let server;
  let closed;
  let serverError;
  let stdout = '';

  const waitFor = async (read, timeout, message) => {
    const deadline = performance.now() + timeout;
    while (performance.now() < deadline) {
      if (serverError) throw serverError;
      assert.equal(server.exitCode, null, 'Hub CLI exited before the expected state');
      assert.equal(server.signalCode, null, 'Hub CLI was terminated before the expected state');
      const value = read();
      if (value) return value;
      await new Promise(resolve => setTimeout(resolve, 25));
    }
    assert.fail(message);
  };
  const readyPort = () => {
    if (serverError) throw serverError;
    const lines = stdout.slice(0, stdout.lastIndexOf('\n') + 1);
    const addresses = [...lines.matchAll(/^Pilot Runner HTTPS: https:\/\/127\.0\.0\.1:(\d+)\/runner\/v1\/\r?$/gm)];
    assert.ok(addresses.length <= 1, 'Expected exactly one Hub loopback address');
    if (addresses.length === 0) return undefined;
    const port = Number(addresses[0][1]);
    assert.ok(Number.isInteger(port) && port >= 1 && port <= 65535, 'Invalid Hub readiness port');
    return port;
  };

  try {
    const tls = certificate();
    const client = certificate();
    await writeFile(caPath, tls.cert);
    await writeFile(serverKeyPath, tls.key, { mode: 0o600 });
    hub = openHub(database);
    const hubCli = fileURLToPath(new URL('./hub.mjs', import.meta.url));
    server = spawn(process.execPath,
      [hubCli, database, 'serve', '127.0.0.1', '0', serverKeyPath, caPath, '--enable-schedules'],
      { cwd: root, env: {}, windowsHide: true, timeout: 150_000, stdio: ['ignore', 'pipe', 'ignore'] });
    closed = new Promise(resolve => server.once('close', resolve));
    server.on('error', error => { serverError ??= error; });
    server.stdout.setEncoding('utf8');
    server.stdout.on('data', chunk => {
      if (serverError) return;
      if (stdout.length + chunk.length > 16_384) {
        serverError = new Error('Hub CLI exceeded its stdout limit');
        server.kill();
        return;
      }
      stdout += chunk;
    });
    const port = await waitFor(readyPort, 10_000, 'Hub CLI did not announce its loopback port');
    const url = `https://127.0.0.1:${port}`;
    const runner = 'host-memory-fixture';
    const fingerprint = new X509Certificate(client.cert).fingerprint256;
    const { token } = hub.invite(runner);
    const peer = { url, ca: tls.cert, ...client };
    const request = (action, body) => runnerRequest(peer, action, body, agent);
    assert.equal((await request('join', { token })).state, 'pending');
    const plan = { kind: 'host-memory', planRevision: 1 };
    const id = 'scheduled-host-memory-fixture';
    await assert.rejects(request('host-memory-opt-in',
      { hostMemoryProfile: 'builtin-host-memory-v1' }), { status: 403 });
    hub.approve(runner, fingerprint);

    management = createServer(join(root, 'tasks.json'), { runnerScheduleDbPath: database });
    management.listen(0, '127.0.0.1');
    await once(management, 'listening');
    const origin = `http://127.0.0.1:${management.address().port}`;
    const endpoint = `${origin}/api/local/schedules`;
    const scheduleRequest = async (query = '', options = {}) => {
      const response = await fetch(endpoint + query, {
        ...options,
        headers: { Origin: origin, 'Sec-Fetch-Site': 'same-origin', ...options.headers },
        redirect: 'error',
        signal: AbortSignal.timeout(5_000),
      });
      return { status: response.status, body: await response.json() };
    };
    const postSchedule = firstUtc => scheduleRequest('', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ scheduleId: id, runner, firstUtc, intervalSeconds: '60', taskKind: plan.kind, planRevision: plan.planRevision }),
    });
    const denied = await postSchedule(new Date(Date.now() + 60_000).toISOString());
    assert.equal(denied.status, 403);

    const certPath = join(root, 'runner.pem');
    const keyPath = join(root, 'runner-key.pem');
    const configPath = join(root, 'runner.json');
    const stateDir = join(root, 'state');
    await writeFile(certPath, client.cert);
    await writeFile(keyPath, client.key, { mode: 0o600 });
    await mkdir(stateDir);
    await writeFile(configPath, JSON.stringify({ url, caFile: caPath, certFile: certPath, keyFile: keyPath, stateDir }));

    const cli = fileURLToPath(new URL('./cli.mjs', import.meta.url));
    const run = () => promisify(execFile)(process.execPath, [cli, configPath, 'run-host-memory'], {
      cwd: root, env: {}, timeout: 15_000, maxBuffer: 16_384, windowsHide: true,
    });

    await run();
    const firstUtc = new Date(Date.now() + 1_000).toISOString();
    const created = await postSchedule(firstUtc);
    assert.equal(created.status, 200);
    assert.equal(created.body.runner, runner);
    assert.deepEqual(created.body.plan, plan);
    const schedule = () => hub.scheduleOverview().schedules.find(entry => entry.scheduleId === id);
    const assigned = await waitFor(() => {
      const occurrence = schedule()?.latestOccurrence;
      return occurrence?.status === 'assigned' ? occurrence : undefined;
    }, 30_000, 'The Hub CLI did not assign the scheduled host-memory occurrence');
    assert.ok(typeof assigned.workId === 'string' && assigned.workId.length > 0);
    const { stdout: output } = await run();
    assert.equal(JSON.parse(output).state, 'returned');
    assert.equal(JSON.parse(output).workId, assigned.workId);
    assert.equal(assigned.dueMs, Date.parse(firstUtc));
    const expectedHistory = [{ dueMs: assigned.dueMs, status: 'result-recorded' }];
    assert.deepEqual(hub.scheduleHistory(id), expectedHistory);
    const history = await scheduleRequest(`?${new URLSearchParams({ scheduleId: id })}`);
    assert.equal(history.status, 200);
    assert.deepEqual(history.body, { status: 'ready', occurrences: expectedHistory });
    assert.equal(readyPort(), port);

    const { latestOccurrence, lastResult } = schedule();
    assert.equal(latestOccurrence.workId, assigned.workId);
    assert.equal(lastResult?.workId, assigned.workId);
    assert.equal(lastResult.dueMs, assigned.dueMs);
    assert.equal(lastResult.result.status, 'completed');
    const { totalBytes, freeBytes } = lastResult.result;
    assert.ok(Number.isSafeInteger(totalBytes) && totalBytes > 0, 'Expected a positive memory total');
    assert.ok(Number.isSafeInteger(freeBytes) && freeBytes >= 0 && freeBytes <= totalBytes, 'Expected valid free memory');

    const overview = await scheduleRequest();
    assert.equal(overview.status, 200);
    assert.equal(overview.body.status, 'ready');
    const servedSchedule = overview.body.schedules.find(entry => entry.scheduleId === id);
    assert.equal(servedSchedule?.latestOccurrence?.workId, assigned.workId);
    assert.deepEqual(servedSchedule?.lastResult, lastResult);
  } finally {
    agent.destroy();
    const managementClosed = management?.listening ? new Promise(resolve => {
      management.close(resolve);
      management.closeAllConnections();
    }) : undefined;
    try {
      if (server) {
        const force = setTimeout(() => {
          if (server.exitCode === null && server.signalCode === null) server.kill('SIGKILL');
        }, 2_000);
        try {
          if (server.exitCode === null && server.signalCode === null) server.kill();
          await closed;
        } finally {
          clearTimeout(force);
        }
      }
    } finally {
      try {
        await managementClosed;
        hub?.close();
      } finally {
        const resolvedRoot = await realpath(root);
        assert.equal(dirname(resolvedRoot), fixtureParent, 'fixture cleanup must stay in the temporary area');
        assert.equal(resolvedRoot, root, 'fixture cleanup is not allowed through a redirected path');
        await rm(root, { recursive: true, force: true });
      }
    }
  }
});

test('human-released correction binds intake and registered Runner receipts across restart', {
  skip: (!opensslAvailable || !durableRoot || !fixtureGit) && 'requires OpenSSL, native Git and a registered disposable root',
  timeout: 60_000,
}, async (t) => {
  assert.ok(isAbsolute(durableRoot));
  const dir = await mkdtemp(join(await realpath(durableRoot), 'correction-pilot-'));
  const path = join(dir, 'hub.sqlite');
  const outboxPath = join(dir, 'runner.sqlite');
  let now = Date.now();
  let hub = openHub(path, () => now);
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
    cwd: checkout, timeout: 5000, env: { ...Object.fromEntries(Object.entries(process.env).filter(([key]) => /^(?:systemroot|windir|temp|tmp)$/iu.test(key))),
      GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_ALLOW_PROTOCOL: '', GIT_TERMINAL_PROMPT: '0' },
  })).stdout.trim();
  await git('init', '--template=');
  await git('config', '--local', 'core.autocrlf', 'false');
  const file = 'marker.txt';
  const marker = join(checkout, file);
  const expected = Buffer.from('review-ready\noperator-supervised\n');
  const expectedSha256 = createHash('sha256').update(expected).digest('hex');
  await writeFile(marker, 'review-ready\n');
  await git('add', '--', file);
  await git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', '-c', 'commit.gpgsign=false',
    'commit', '-m', 'Synthetic reviewed HEAD');
  const headSha = await git('rev-parse', '--verify', 'HEAD');
  const repositoryId = '123';
  const inspection = createSupervisedCorrection({ checkout, executable: fixtureGit, repositoryId, file, expectedSha256 });
  const tls = certificate();
  const runner = certificate();
  const another = certificate();
  now = Date.now();
  const listen = async (enabled) => {
    server = createRunnerServer(hub, tls, { enableCorrections: enabled });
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

  const intakePath = join(dir, 'intake.sqlite');
  initReviewIntake(intakePath);
  const taskId = 'review-1';
  const reviewRepo = 'fixture-owner/review';
  const operatorKey = 'f'.repeat(64);
  const baseSha = 'b'.repeat(40);
  const intake = createReviewIntake({ path: intakePath, operatorKey, taskId, reviewRepo, clock: () => now, correction: inspection,
    readReview: async (number) => ({ status: 'no-checks', pullState: 'open', repository: reviewRepo, repositoryId,
      installationId: '10', ownerId: '30', pullId: '456', number, baseSha, headSha,
      observedAt: now, expiresAt: now + 10_000 }) });
  const intakeRequest = (body, elevated = false) => {
    const host = '127.0.0.1';
    return intake.handle(Object.assign(Readable.from([Buffer.from(JSON.stringify(body))]), {
      method: 'POST', headers: { 'content-type': 'application/json', ...(elevated
        ? { authorization: `Bearer ${operatorKey}` }
        : { origin: `http://${host}`, 'sec-fetch-site': 'same-origin', 'x-hub-review': '1' }) },
    }), {
      elevated, host,
      readTasks: async () => ({ tasks: [{ id: taskId, project: 'Fixture', sourceUrl: `https://github.com/${reviewRepo}/pull/1` }] }),
      reply: (status, body) => ({ status, body: JSON.parse(body) }),
    });
  };
  const target = { taskId, baseSha, headSha };
  const inspected = await intakeRequest({ ...target, operation: 'inspect' });
  assert.equal(inspected.status, 200);
  const { scopeId } = inspected.body.scope;
  const exact = { ...target, scopeId };
  const saved = await intakeRequest({ ...exact, operation: 'submit', feedback: 'Update the fixture marker.' });
  assert.equal(saved.status, 200);
  assert.equal(saved.body.state, 'awaiting_intake');
  assert.equal(saved.body.attempt, null);
  assert.deepEqual(hub.inspect().tasks, []);
  const direct = { ...exact, operation: 'direct' };
  const released = await intakeRequest(direct);
  assert.equal(released.status, 200);
  assert.equal(released.body.state, 'released');
  const { attemptId, binding } = released.body.attempt;
  assert.equal(released.body.attempt.release.mode, 'human_direct');
  assert.deepEqual(binding, { taskId, attemptId, repositoryId,
    prId: '456', number: 1, headSha });
  assert.deepEqual(await intakeRequest(direct), released);
  const started = await intakeRequest({ ...exact, operation: 'start-correction', attemptId }, true);
  assert.equal(started.status, 202);
  assert.deepEqual(started.body.handoff.binding, binding);
  assert.deepEqual(started.body.handoff.release, released.body.attempt.release);
  const release = { runner: 'correction-runner', fingerprint, repoId: 'fixture', ...started.body.handoff.binding,
    file: started.body.handoff.file, expectedBytes: expected.length, expectedSha256,
    releasedAt: now, expiresAt: now + 10_000 };
  const claim = { correctionProfile: CORRECTION_PROFILE };
  assert.equal(await send('claim', claim), null);
  assert.throws(() => hub.releaseCorrection('correction-work', release), { status: 403 });
  hub.approveGit(release.runner, fingerprint, release.repoId);
  assert.throws(() => hub.releaseCorrection('correction-work', { ...release, argv: [] }), { status: 400 });
  assert.throws(() => hub.releaseCorrection('correction-work', { ...release, file: '../marker.txt' }), { status: 400 });
  assert.throws(() => hub.releaseCorrection('correction-work', { ...release, expiresAt: now, releasedAt: now - 1 }), { status: 409 });
  assert.throws(() => hub.releaseCorrection('correction-work', { ...release,
    fingerprint: new X509Certificate(another.cert).fingerprint256 }), { status: 403 });
  const acceptedRelease = hub.releaseCorrection('correction-work', release);
  assert.deepEqual(acceptedRelease, { workId: 'correction-work', runner: release.runner });
  assert.deepEqual(hub.releaseCorrection('correction-work', { ...release }), acceptedRelease);
  assert.throws(() => hub.releaseCorrection('correction-work', {
    ...release, expiresAt: release.expiresAt - 1,
  }), { status: 409, message: 'Correction already released' });
  assert.throws(() => hub.releaseCorrection('duplicate-work', release), { status: 409 });
  assert.equal(await send('claim'), null);
  assert.equal(await send('claim', claim, another), null);
  await assert.rejects(send('claim', { ...claim, path: 'marker.txt' }), { status: 400 });
  const task = await send('claim', claim);
  assert.deepEqual(task.release, release);
  assert.deepEqual(task.scope, gitScope('fixture'));
  const pair = { workId: task.workId, attemptId: task.attemptId };
  assert.equal(task.receipt.requestId, pair.attemptId);
  assert.notEqual(pair.attemptId, attemptId);
  await assert.rejects(send('start', pair, another), { status: 404 });

  await new Promise((resolve) => server.close(resolve));
  hub.close();
  hub = openHub(path, () => now);
  send = await listen(false);
  await assert.rejects(send('claim', claim), { status: 403 });
  await assert.rejects(send('start', pair), { status: 403 });
  await new Promise((resolve) => server.close(resolve));
  send = await listen(true);
  assert.deepEqual(await send('claim', claim), task);
  assert.equal(await inspection.prepare({ headSha: '0'.repeat(40) }), null);
  let result;
  let completions = 0;
  const correction = {
    workId: pair.workId, release, prepare: inspection.prepare,
    async complete(binding, preEdit) {
      completions++;
      assert.equal(preEdit.preEditHeadSha, headSha);
      await assert.rejects(send('start', pair), { status: 409 });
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
  const clock = () => now;
  await assert.rejects(runOnce(send, outbox, noPilot, { clock, correction: { ...correction,
    release: { ...release, headSha: '0'.repeat(40) } } }), { status: 403 });
  assert.equal(hub.inspect().tasks[0].startedAt, null);
  let runnerReceipt;
  await assert.rejects(runOnce(async (action, body) => {
    if (action !== 'result') return send(action, body);
    assert.ok(result);
    await assert.rejects(send('result', body, another), { status: 404 });
    for (const bad of [{ headSha: '4'.repeat(40) }, { fileBytes: 1 }, { fileSha256: '4'.repeat(64) },
      { changedPaths: [release.file, 'other.txt'] }, { diffSha256: 'bad' }]) {
      await assert.rejects(send('result', { ...pair, result: { ...result, ...bad } }), { status: 409 });
    }
    runnerReceipt = await send(action, body);
    await assert.rejects(send('result', { ...pair, result: { status: 'verification-failed' } }), { status: 409 });
    throw new Error('fixture lost the result acknowledgement');
  }, outbox, noPilot, { clock, correction }), /lost the result acknowledgement/);
  outbox.close();
  outbox = openOutbox(outboxPath);
  assert.deepEqual(await runOnce(async (action, body) => {
    const receipt = await send(action, body);
    if (action === 'result') assert.deepEqual(receipt, runnerReceipt);
    return receipt;
  }, outbox, noPilot, { clock, correction }), { state: 'idle', replayed: 1 });
  assert.equal(completions, 1);
  assert.deepEqual(hub.inspect().tasks[0].result, result);
  assert.deepEqual(runnerReceipt, { ...pair, completedAt: now });

  const finish = () => intakeRequest({ ...exact, operation: 'finish-correction', attemptId }, true);
  const finished = await finish();
  assert.equal(finished.status, 200);
  assert.equal(finished.body.state, 'acknowledged');
  assert.equal(finished.body.attempt.attemptId, attemptId);
  assert.equal(finished.body.attempt.claimReceipt.requestId, attemptId);
  const { receipt } = finished.body.attempt;
  assert.deepEqual(receipt.binding, binding);
  assert.equal(receipt.preEditHeadSha, result.headSha);
  assert.deepEqual(receipt.changedPaths, result.changedPaths);
  assert.equal(receipt.fileSha256, result.fileSha256);
  assert.equal(receipt.diffSha256, result.diffSha256);
  assert.deepEqual(await finish(), finished);

  const expiring = { ...release, attemptId: `correction:${'b'.repeat(64)}` };
  hub.releaseCorrection('expiring-work', expiring);
  const expired = await send('claim', claim);
  now = expiring.expiresAt;
  await assert.rejects(send('start', { workId: expired.workId, attemptId: expired.attemptId }), (error) => {
    assert.equal(error.receipt?.status, 'expired-unstarted');
    return true;
  });
  assert.equal(await send('claim', claim), null);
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
