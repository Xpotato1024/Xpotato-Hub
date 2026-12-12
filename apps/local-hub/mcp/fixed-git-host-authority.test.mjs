import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { X509Certificate } from 'node:crypto';
import { once } from 'node:events';
import { createServer, request } from 'node:https';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { execute, loadData, localProjectId, writeData } from '../storage/store.mjs';
import { launchHeadlessMcp } from './stdio-readonly.mjs';
import { protocolVersion } from './server.mjs';
import { openHub } from '../../local-runner/storage.mjs';
import { createFixedGitRunnerServer, runnerRequest } from '../../local-runner/transport.mjs';
import { GIT_PROFILE } from '../../local-runner/git-contract.mjs';
import { createFixedGitHostAuthority } from './fixed-git-host-authority.mjs';

const openssl = process.env.HUB_PILOT_OPENSSL ?? 'openssl';
const skip = spawnSync(openssl, ['version'], { stdio: 'ignore' }).status !== 0 && 'OpenSSL is required for synthetic certificates';
function fixtureCerts() {
  const pem = execFileSync(openssl, ['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:P-256',
    '-noenc', '-days', '1', '-subj', '/CN=fixed-git-fixture',
    '-addext', 'subjectAltName=IP:127.0.0.1', '-keyout', '-', '-out', '-'],
  { encoding: 'utf8', timeout: 10000, stdio: ['ignore', 'pipe', 'pipe'] });
  const cert = pem.match(/-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----/u)[0];
  const x509 = new X509Certificate(cert);
  return { cert, key: pem.match(/-----BEGIN PRIVATE KEY-----[\s\S]+?-----END PRIVATE KEY-----/u)[0],
    fingerprint: x509.fingerprint256, validFrom: Date.parse(x509.validFrom), validTo: Date.parse(x509.validTo) };
}

test('loopback TLS key possession and owner ticket cannot substitute for the active Runner Git grant', { skip }, async () => {
  const tls = fixtureCerts(), agent = fixtureCerts(), runner = fixtureCerts();
  const now = Date.now();
  const queue = openHub(':memory:', () => now);
  const scope = { action: GIT_PROFILE, projectId: 'project-1', taskId: 'task-1', orchestratorId: 'agent-1',
    ticketId: 'ticket-1', approvalRef: 'approval-1', sourceRef: 'source-1', runnerId: 'runner-1',
    repoId: 'repo-1', expectedSha: 'a'.repeat(40), runnerCertificate: runner.cert, orchestratorFingerprint: agent.fingerprint };
  const selector = { projectId: scope.projectId, taskId: scope.taskId, ticketId: scope.ticketId };
  const approved = { sourceRef: scope.sourceRef, notBeforeMs: now - 1000, intentRef: 'intent-1', planVersion: 1,
    ticket: { expiresAtMs: now + 1000, binding: { ...selector, intentRef: 'intent-1', planVersion: 1,
      actorId: scope.orchestratorId, approvalRef: scope.approvalRef, profile: scope.action, runnerId: scope.runnerId,
      fingerprint: runner.fingerprint, repoId: scope.repoId, expectedSha: scope.expectedSha } } };
  let record = approved;
  const host = createFixedGitHostAuthority({ scope, readOwnerApproval: () => record,
    readGitEnrollment: (id, repo) => queue.readGitEnrollment(id, repo), clock: () => now });
  const server = createServer({ key: tls.key, cert: tls.cert, ca: [agent.cert, runner.cert], requestCert: true, rejectUnauthorized: false,
    minVersion: 'TLSv1.3' }, async (req, res) => {
    const p = await host.authenticate(req);
    res.writeHead(p ? 200 : 401);
    res.end();
  });
  try {
    await once(server.listen(0, '127.0.0.1'), 'listening');
    const hit = cred => new Promise((resolve, reject) => {
      const req = request({ host: '127.0.0.1', port: server.address().port, agent: false, ca: tls.cert,
        ...(cred && { key: cred.key, cert: cred.cert }), headers: { 'x-runner-fingerprint': agent.fingerprint } },
      res => { res.resume(); resolve(res.statusCode); });
      req.once('error', reject); req.end();
    });
    assert.equal(await hit(), 401);
    assert.equal(await hit(runner), 401);
    assert.equal(await hit(agent), 200);
    assert.equal(await host.readStandingTicket({ ...selector, projectId: 'other' }), null);
    assert.equal(await host.readVerifiedRunner(scope.runnerId), null);
    const enrollIdentity = { fingerprint: runner.fingerprint, validFrom: runner.validFrom, validTo: runner.validTo };
    const invite = queue.invite(scope.runnerId);
    queue.join(enrollIdentity, invite.token);
    queue.approve(scope.runnerId, runner.fingerprint);
    queue.approveGit(scope.runnerId, runner.fingerprint, 'other');
    assert.equal(await host.readVerifiedRunner(scope.runnerId), null);
    queue.approveGit(scope.runnerId, runner.fingerprint, scope.repoId);
    assert.deepEqual(await host.readVerifiedRunner(scope.runnerId), enrollIdentity);
    queue.revoke(scope.runnerId);
    assert.equal(await host.readVerifiedRunner(scope.runnerId), null);
    record = { ...approved, ticket: { ...approved.ticket, binding: { ...approved.ticket.binding, expectedSha: 'b'.repeat(40) } } };
    assert.equal(await hit(agent), 401);
    record = { ...approved, sourceRef:'wrong-source' };
    assert.equal(await hit(agent), 401);
    record = { ...approved, notBeforeMs:now + 1 };
    assert.equal(await hit(agent), 401);
    record = null;
    assert.equal(await hit(agent), 401);
    record = { ...approved, ticket: { ...approved.ticket, expiresAtMs: now } };
    assert.equal(await hit(agent), 401);
  } finally {
    await new Promise(resolve => server.close(resolve));
    queue.close();
  }
});

test('exported fixed TLS launcher dispatches and replays only the approved Git check', { skip }, async t => {
  const base = await mkdtemp(join(tmpdir(), 'hub-mtls-'));
  const dataPath = join(base, 'ledger.json'), queue = openHub(join(base, 'runner.sqlite'));
  let launched, runnerServer;
  t.after(async () => {
    await launched?.close();
    if (runnerServer?.listening) await new Promise(resolve => runnerServer.close(resolve));
    queue.close();
    await rm(base, { recursive: true, force: true });
  });
  const tls = fixtureCerts(), agent = fixtureCerts(), runner = fixtureCerts();
  const taskId = 'fixed-task', project = 'Fixed Project';
  const projectId = localProjectId(project);
  const at = new Date().toISOString();
  await writeData(dataPath, { schemaVersion: 1, revision: 1, seededAt: at, updatedAt: at,
    sourceNote: 'synthetic', sourceThread: null, history: [], tasks: [
      { id: taskId, project, title: 'Check the fixed checkout', status: '準備済', nextAction: 'Read SHA', owner: 'fixture',
        deadline: null, updatedAt: at, verifiedAt: null, sourceUrl: null, progressThread: null, progressRef: null,
        notes: '', completionNote: '' },
    ] });
  const scope = { action: GIT_PROFILE, taskId, projectId, orchestratorId: 'agent-1', ticketId: 'ticket-1',
    approvalRef: 'approval-1', sourceRef: 'owner-ref-1', runnerId: 'runner-1', repoId: 'repo-1', expectedSha: 'a'.repeat(40),
    orchestratorFingerprint: agent.fingerprint, runnerCertificate: runner.cert };
  const policy = { environment: 'LLM-01', scope: 'git-read-only', approvalRef: scope.approvalRef,
    executionApproved: true, authorizedKinds: ['agent'], nextAction: 'Read SHA' };
  await execute(dataPath, { operation: 'register', revision: 1, reason: 'fixture', commandId: 'register-fixture', taskId, ...policy });
  const actor = { id: scope.orchestratorId, role: 'orchestrator', kind: 'agent', taskIds: [taskId], allowedEnvironments: ['LLM-01'] };
  const claimed = await execute(dataPath, { operation: 'claim', revision: 2, reason: 'fixture', commandId: 'claim-fixture',
    taskId, leaseMs: 60000 }, actor);
  const selector = { taskId, ticketId: scope.ticketId };
  const now = Date.now();
  const ticket = { expiresAtMs: now + 30000, binding: { ...selector, projectId, actorId: actor.id,
    planVersion: 1, intentRef: 'intent-1', approvalRef: scope.approvalRef, environment: policy.environment, scope: policy.scope,
    runId: claimed.receipt.runId, fence: claimed.receipt.fence, runnerId: scope.runnerId, fingerprint: runner.fingerprint,
    repoId: scope.repoId, expectedSha: scope.expectedSha, profile: GIT_PROFILE } };
  const standing = { sourceRef: scope.sourceRef, planVersion: 1, intentRef: 'intent-1', notBeforeMs: now - 1000, ticket };
  let grant = standing;
  const config = { dataPath, fixedTls: { tls: { key: tls.key, cert: tls.cert, ca: agent.cert }, queue, scope,
    readOwnerApproval: () => grant } };
  await assert.rejects(launchHeadlessMcp([], {dataPath}), /authenticated, project-scoped/);
  await assert.rejects(launchHeadlessMcp(['--mcp-tls'], config), /CLI options/);
  launched = await launchHeadlessMcp([], config);
  assert.equal(launched.server, undefined);
  await assert.rejects(launched.listen('0.0.0.0'), /loopback TLS port/);
  const { port } = await launched.listen();
  let rpcId = 0;
  function call(cred, args = selector, extra = {}, name = 'hub_dispatch_registered_git') {
    return new Promise((resolve, reject) => {
      const req = request({ host: '127.0.0.1', port, path: '/mcp', method: 'POST', agent: false, ca: tls.cert,
        ...(cred && { cert: cred.cert, key: cred.key }), headers: { 'content-type': 'application/json',
          'mcp-protocol-version': protocolVersion, 'mcp-method': 'tools/call', 'mcp-name': name, ...extra } }, async res => {
        const chunks = [];
        for await (const chunk of res) chunks.push(chunk);
        resolve({ status: res.statusCode, json: JSON.parse(Buffer.concat(chunks)) });
      });
      req.once('error', reject);
      req.end(JSON.stringify({ jsonrpc: '2.0', method: 'tools/call', id: ++rpcId, params: { name, arguments: args,
        _meta: { 'io.modelcontextprotocol/protocolVersion': protocolVersion, 'io.modelcontextprotocol/clientCapabilities': {} } } }));
    });
  }

  await assert.rejects(call(null, selector, { 'x-runner-fingerprint': agent.fingerprint }));
  await assert.rejects(call(runner));
  assert.equal((await call(agent, selector, { origin: 'https://example.invalid' })).status, 403);
  assert.equal((await call(agent, selector, {}, 'hub_execution_claim')).json.error.code, -32602);
  assert.equal((await call(agent)).json.error.code, 1003);
  assert.deepEqual(queue.inspect().tasks, []);

  const peer = { fingerprint: runner.fingerprint, validFrom: runner.validFrom, validTo: runner.validTo };
  queue.join(peer, queue.invite(scope.runnerId).token);
  queue.approve(scope.runnerId, peer.fingerprint);
  queue.approveGit(scope.runnerId, peer.fingerprint, scope.repoId);
  assert.equal((await call(agent, { ...selector, expectedSha: 'b'.repeat(40) })).json.error.code, -32602);
  const response = (await call(agent)).json.result.structuredContent;
  assert.equal(response.state, 'accepted');
  const replay = (await call(agent)).json.result.structuredContent;
  assert.deepEqual(replay, response);
  assert.equal(queue.inspect().tasks.length, 1);
  const row = queue.readRegisteredGit(response.workId);
  assert.equal(row.repoId, scope.repoId);
  assert.equal(row.expectedSha, scope.expectedSha);
  assert.equal(queue.claim(peer, undefined, GIT_PROFILE), null);
  assert.throws(() => queue.start(peer, response.workId, row.attemptId), { status: 403 });

  runnerServer = createFixedGitRunnerServer(launched.controller, tls, launched.controller.withRunningObservation);
  await once(runnerServer.listen(0, '127.0.0.1'), 'listening');
  const send = (action, body) => runnerRequest({
    url: 'https://127.0.0.1:' + runnerServer.address().port, ...runner, ca: tls.cert,
  }, action, body);
  const got = await send('claim', {gitProfile:GIT_PROFILE});
  assert.equal(got.attemptId, row.attemptId);
  const work = { workId: got.workId, attemptId: got.attemptId };
  grant = null;
  assert.equal((await call(agent)).status, 401);
  await assert.rejects(send('start', work), { status: 403 });
  grant = standing;
  assert.ok(Number.isSafeInteger((await send('start', work)).startedAt));
  await assert.rejects(send('start', work), { status: 409 });
  await send('result', { ...work, result: { status: 'matched', headSha: scope.expectedSha, dirty: false } });
  assert.deepEqual((await call(agent)).json.result.structuredContent, response);
  assert.ok((await loadData(dataPath)).workflow.items[0].runs[0].result);
  assert.equal(queue.inspect().tasks.length, 1);
});
