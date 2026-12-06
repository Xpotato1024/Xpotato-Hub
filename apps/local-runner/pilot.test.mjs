import assert from 'node:assert/strict';
import { execFile, spawnSync } from 'node:child_process';
import { X509Certificate } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { dirname, isAbsolute, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { Duplex } from 'node:stream';
import { Agent, createServer } from 'node:https';
import { connect as tlsConnect } from 'node:tls';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import test from 'node:test';
import { createRunnerClient, createRunnerServer, runnerRequest } from './transport.mjs';
import { openHub } from './storage.mjs';
import { openOutbox } from './sqlite.mjs';
import { runOnce, codexInvocation, parseOutput } from './runner.mjs';
import { PREFIX, PROFILE, sumBrief } from './protocol.mjs';
import { watchRunner } from './watch.mjs';
import { MAX_TEXT_BYTES, REVIEW_PROFILE, reviewSnapshot } from './document-review.mjs';

const briefA = sumBrief('17, 25');
const briefB = sumBrief('101, -9, 8');
const result = (answer) => ({ status: 'completed', answer });
const durableRoot = process.env.HUB_PILOT_TEST_ROOT;

const gitOpenSsl = 'C:\\Program Files\\Git\\mingw64\\bin\\openssl.exe';
const openssl = process.env.HUB_PILOT_OPENSSL || (existsSync(gitOpenSsl) ? gitOpenSsl : 'openssl');
const opensslAvailable = spawnSync(openssl, ['version'], { stdio: 'ignore' }).status === 0;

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

function memoryConnection(server) {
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
  return client;
}

function memoryAgent(server) {
  const agent = new Agent({ maxCachedSessions: 0 });
  agent.createConnection = (options) => tlsConnect({ ...options, socket: memoryConnection(server) });
  return agent;
}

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

test('watch transport uses fresh authenticated TLS sockets with its isolated client context', {
  skip: !opensslAvailable && 'OpenSSL is required for ephemeral TLS certificates',
}, async (t) => {
  const serverIdentity = certificate();
  const clientIdentity = certificate();
  const untrustedServer = certificate();
  const fingerprint = new X509Certificate(clientIdentity.cert).fingerprint256;
  const sockets = [];
  const server = createServer({
    ...serverIdentity, ca: clientIdentity.cert, requestCert: true, rejectUnauthorized: true,
  }, (req, res) => {
    const socket = req.socket;
    sockets.push({
      socket, protocol: socket.getProtocol(), resumed: socket.isSessionReused(),
      authorized: socket.authorized, fingerprint: socket.getPeerX509Certificate().fingerprint256,
    });
    if (req.url === PREFIX + 'claim') res.end('null');
    else res.writeHead(404).end('{}');
  });
  const agents = new Set();
  const contexts = new Set();
  const createConnection = Agent.prototype.createConnection;
  t.mock.method(Agent.prototype, 'createConnection', function (options) {
    agents.add(this);
    contexts.add(options.secureContext);
    return createConnection.call(this, { ...options, socket: memoryConnection(server) });
  });
  const config = { ...clientIdentity, ca: serverIdentity.cert, url: 'https://127.0.0.1:48443' };
  const request = createRunnerClient(config);
  const outbox = openOutbox(':memory:');
  t.after(() => outbox.close());
  const controller = new AbortController();
  const delays = [];
  let stepError;
  const step = () => runOnce(request, outbox, () => assert.fail('unexpected launch')).catch((error) => {
    stepError = error;
    throw error;
  });
  assert.deepEqual(await watchRunner(step, {
    signal: controller.signal,
    report: () => { throw stepError; },
    sleep: async (delay) => {
      delays.push(delay);
      if (delays.length === 3) controller.abort();
    },
  }), { state: 'stopped' });
  assert.deepEqual(delays, [1000, 2000, 4000]);
  assert.equal(agents.size, 3);
  assert.equal(contexts.size, 1);
  assert.ok([...contexts][0]);
  assert.equal(new Set(sockets.map(({ socket }) => socket)).size, 3);
  for (const observed of sockets) {
    assert.equal(observed.protocol, 'TLSv1.3');
    assert.equal(observed.resumed, false);
    assert.equal(observed.authorized, true);
    assert.equal(observed.fingerprint, fingerprint);
  }

  await assert.rejects(createRunnerClient({ ...config, ca: untrustedServer.cert })('claim'), {
    code: 'DEPTH_ZERO_SELF_SIGNED_CERT',
  });
  await assert.rejects(createRunnerClient({ ...config, url: 'https://127.0.0.2:48443' })('claim'), {
    code: 'ERR_TLS_CERT_ALTNAME_INVALID',
  });
  // The same warmed client must reject a peer that replaces the original server identity.
  server.setSecureContext({ ...untrustedServer, ca: clientIdentity.cert });
  await assert.rejects(request('claim'), { code: 'DEPTH_ZERO_SELF_SIGNED_CERT' });
  assert.equal(sockets.length, 3);
  server.setSecureContext({ ...serverIdentity, ca: clientIdentity.cert });
  assert.equal(await request('claim'), null);
});

test('pilot HTTPS flow pairs two independent workers and restricts both to their assignment', {
  skip: !opensslAvailable && 'OpenSSL is required for ephemeral TLS certificates',
}, async (t) => {
  const hub = openHub(':memory:');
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
