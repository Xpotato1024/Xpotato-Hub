import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { X509Certificate } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import { dirname, isAbsolute, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import test from 'node:test';
import { sumBrief } from './protocol.mjs';
import { openOutbox } from './sqlite.mjs';
import { openHub } from './storage.mjs';
import { createRunnerServer, runnerRequest } from './transport.mjs';
import { runnerOutboxName } from './workspace-inventory.mjs';

const exec = promisify(execFile);
const testRoot = process.env.HUB_PILOT_TEST_ROOT;
const openssl = process.env.HUB_PILOT_OPENSSL;
const cli = fileURLToPath(new URL('./cli.mjs', import.meta.url));

test('registered Runner CLI replays a persisted result without another launch', {
  skip: process.platform !== 'linux' ? 'requires a Linux shebang fixture'
    : (!testRoot || !openssl) && 'set HUB_PILOT_TEST_ROOT and HUB_PILOT_OPENSSL to absolute paths',
  timeout: 60_000,
}, async () => {
  assert.ok(isAbsolute(testRoot) && isAbsolute(openssl));
  assert.match(process.execPath, /^\/\S{1,120}$/u);
  const parent = await realpath(testRoot);
  const root = await mkdtemp(join(parent, 'runner-cli-'));
  let server;
  let hub;
  try {
    const codexHome = join(root, 'codex');
    const workspaceRoot = join(root, 'workspaces');
    const stateDir = join(root, 'state');
    for (const dir of [codexHome, workspaceRoot, stateDir]) await mkdir(dir);

    const opensslConfig = join(root, 'openssl.cnf');
    await writeFile(opensslConfig, '[req]\ndistinguished_name = dn\n[dn]\n');
    const child = { cwd: root, timeout: 10_000, maxBuffer: 16_384 };
    const env = { HOME: root, TEMP: root, TMP: root, TMPDIR: root };
    const certificate = async (name) => {
      const certFile = join(root, name + '.pem');
      const keyFile = join(root, name + '-key.pem');
      await exec(openssl, ['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:P-256',
        '-noenc', '-days', '1', '-config', opensslConfig, '-subj', '/CN=' + name,
        '-addext', 'subjectAltName=IP:127.0.0.1', '-keyout', keyFile, '-out', certFile],
      { ...child, env: { ...env, OPENSSL_CONF: opensslConfig } });
      return { certFile, keyFile, cert: await readFile(certFile), key: await readFile(keyFile) };
    };
    const tls = await certificate('hub-fixture');
    const worker = await certificate('runner-fixture');
    const other = await certificate('other-fixture');
    const fingerprint = new X509Certificate(worker.cert).fingerprint256;
    const executable = join(root, 'worker.exe');
    const brief = sumBrief('17, 25');
    await writeFile(executable, [
      '#!' + process.execPath,
      "const assert = require('node:assert/strict');",
      "const fs = require('node:fs');",
      "fs.appendFileSync('launches', 'launch\\n');",
      'assert.equal(process.env.CODEX_HOME, ' + JSON.stringify(codexHome) + ');',
      'assert.equal(process.env.HOME, ' + JSON.stringify(root) + ');',
      'assert.equal(process.env.TEMP, process.cwd());',
      'assert.equal(process.env.OPENAI_API_KEY, undefined);',
      "assert.ok(process.argv.includes('--json'));",
      "assert.equal(process.argv.at(-1), '-');",
      "assert.ok(fs.readFileSync(0, 'utf8').endsWith(" + JSON.stringify(brief + '\n') + '));',
      "console.log(JSON.stringify({type: 'item.completed', item: {type: 'agent_message', text: '42'}}));",
    ].join('\n') + '\n', { mode: 0o700 });

    hub = openHub(join(root, 'hub.sqlite'));
    const accepted = [];
    let claims = 0;
    let starts = 0;
    let failClaim = false;
    let lastClaim;
    server = createRunnerServer({
      ...hub,
      claim(...args) {
        claims++;
        lastClaim = args;
        if (failClaim) throw new Error('fixture-secret-error');
        return hub.claim(...args);
      },
      start(...args) {
        starts++;
        return hub.start(...args);
      },
      result(...args) {
        const receipt = hub.result(...args);
        accepted.push(receipt);
        if (accepted.length === 1) throw new Error('Synthetic failure after result commit');
        return receipt;
      },
    }, tls);
    const listening = once(server, 'listening');
    server.listen(0, '127.0.0.1');
    await listening;
    const url = 'https://127.0.0.1:' + server.address().port;
    const connect = ({ cert, key }) => (action, body) => runnerRequest({ url, ca: tls.cert, cert, key }, action, body);
    const enroll = async (name, credential) => {
      const send = connect(credential);
      assert.equal((await send('join', { token: hub.invite(name).token })).state, 'pending');
      hub.approve(name, new X509Certificate(credential.cert).fingerprint256);
      return send;
    };
    const send = await enroll('runner-fixture', worker);
    const sendOther = await enroll('other-fixture', other);
    assert.equal((await send('status')).fingerprint, fingerprint);
    const workId = 'cli-sum-fixture';
    hub.dispatch('runner-fixture', workId, brief);
    assert.equal(await sendOther('claim'), null);
    const claimsBeforeRejectedConfig = claims;

    const config = join(root, 'runner.json');
    const connection = { url, caFile: tls.certFile, certFile: worker.certFile, keyFile: worker.keyFile, stateDir };
    const settings = { ...connection, executable, workspaceRoot, codexHome };
    const run = (command = 'run') => exec(process.execPath, [cli, config, command], {
      ...child, env: { ...env, OPENAI_API_KEY: 'synthetic-sentinel' },
    });
    await writeFile(config, JSON.stringify({ ...settings, nativeExecution: true }));
    await assert.rejects(run(), (error) => error.code === 1 && /Unexpected request fields/u.test(error.stderr));
    assert.equal(claims, claimsBeforeRejectedConfig);
    assert.equal(hub.inspect().tasks[0].receipt, null);
    assert.deepEqual(await readdir(workspaceRoot), []);

    await writeFile(config, JSON.stringify(settings));
    await assert.rejects(run(), (error) => error.code === 1 && /Pilot Hub storage or server error/u.test(error.stderr));
    const ledger = hub.inspect();
    const [task] = ledger.tasks;
    assert.equal(ledger.runners.find(row => row.runner === task.runner).fingerprint, fingerprint);
    assert.equal(task.runner, 'runner-fixture');
    assert.equal(task.workId, workId);
    assert.deepEqual(task.result, { status: 'completed', answer: 42 });
    assert.equal(task.receipt.requestId, task.attemptId);
    assert.ok(Number.isSafeInteger(task.startedAt));
    assert.ok(Number.isSafeInteger(task.completedAt));
    const envelope = { workId, attemptId: task.attemptId, result: task.result };
    const receipt = { workId, attemptId: task.attemptId, completedAt: task.completedAt };
    const outboxPath = join(stateDir, runnerOutboxName({ url, fingerprint, ca: tls.cert }));
    const pending = () => {
      const outbox = openOutbox(outboxPath);
      try {
        return outbox.pending();
      } finally {
        outbox.close();
      }
    };
    assert.deepEqual(pending(), [envelope]);
    await assert.rejects(sendOther('result', envelope), { status: 404 });
    assert.throws(() => hub.dispatch('other-fixture', workId, brief), { status: 409 });

    const { stdout } = await run();
    assert.deepEqual(JSON.parse(stdout), {
      state: 'idle', replayed: 1, runnerFingerprint: fingerprint, resultReceiptCount: 1, resultReceipts: [receipt],
    });
    assert.deepEqual(accepted, [receipt, receipt]);
    assert.deepEqual(hub.inspect().tasks, [task]);
    assert.deepEqual(pending(), []);
    assert.equal(starts, 1);
    assert.deepEqual(await readdir(workspaceRoot), [task.attemptId]);
    assert.equal(await readFile(join(workspaceRoot, task.attemptId, 'launches'), 'utf8'), 'launch\n');

    const freshWorkId = 'cli-fresh-fixture';
    hub.dispatch('runner-fixture', freshWorkId, brief);
    assert.deepEqual(JSON.parse((await run()).stdout), {
      state: 'returned', workId: freshWorkId, result: task.result, runnerFingerprint: fingerprint,
      resultReceiptCount: 1, resultReceipts: [accepted[2]],
    });
    assert.deepEqual(pending(), []);
    assert.equal(starts, 2);

    // Replay synthetic arithmetic results through the host-memory CLI without collecting memory.
    const receipts = [];
    const outbox = openOutbox(outboxPath);
    try {
      for (let i = 0; i < 17; i++) {
        const workId = 'cli-backlog-' + i;
        hub.dispatch('runner-fixture', workId, brief);
        const { attemptId } = await send('claim');
        await send('start', { workId, attemptId });
        const entry = { workId, attemptId, result: task.result };
        receipts.push(await send('result', entry));
        outbox.save(entry);
      }
    } finally {
      outbox.close();
    }
    await writeFile(config, JSON.stringify(connection));
    const startsBeforeReplay = starts;
    assert.deepEqual(JSON.parse((await run('run-host-memory')).stdout), {
      state: 'idle', replayed: 17, runnerFingerprint: fingerprint,
      resultReceiptCount: 17, resultReceipts: receipts.slice(0, 16),
    });
    assert.equal(starts, startsBeforeReplay);
    assert.deepEqual(pending(), []);
    assert.deepEqual(JSON.parse((await run('run-host-memory')).stdout), { state: 'idle', replayed: 0 });

    // A confirmed replay must remain observable even if the following claim fails.
    // The step still fails and must not expose the transport error body.
    const retryOutbox = openOutbox(outboxPath);
    try {
      for (const {workId, attemptId} of receipts) retryOutbox.save({workId, attemptId, result:task.result});
    } finally { retryOutbox.close(); }
    failClaim = true;
    await assert.rejects(run('run-host-memory'), error => {
      assert.equal(error.code, 1);
      assert.doesNotMatch(error.stdout + error.stderr, /fixture-secret-error/);
      assert.deepEqual(JSON.parse(error.stdout), {
        state: 'step-failed', runnerFingerprint: fingerprint,
        resultReceiptCount: 17, resultReceipts: receipts.slice(0, 16),
      });
      return true;
    });
    failClaim = false;
    assert.deepEqual(pending(), []);
    assert.equal(starts, startsBeforeReplay);

    // The explicitly selected
    // memory-only command must never request the Git profile.
    await writeFile(config, JSON.stringify(connection));
    const memoryOutcome = JSON.parse((await run('run-host-memory')).stdout);
    assert.equal(memoryOutcome.state, 'idle');
    assert.equal(lastClaim[2], undefined);
    assert.equal(lastClaim[4], 'builtin-host-memory-v1');
  } finally {
    try {
      if (server?.listening) await new Promise(resolve => server.close(resolve));
      hub?.close();
    } finally {
      const resolvedRoot = await realpath(root);
      assert.equal(resolvedRoot, root);
      assert.equal(dirname(resolvedRoot), parent);
      await rm(root, { recursive: true, force: true });
    }
  }
});
