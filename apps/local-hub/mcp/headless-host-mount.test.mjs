import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createServer } from '../server.mjs';
import { loadData, writeData } from '../storage/store.mjs';
import { openOrchestratorBriefStore } from '../orchestrator-intake.mjs';
import { GIT_PROFILE } from '../../local-runner/git-contract.mjs';
import { launchHeadlessMcp } from './stdio-readonly.mjs';
import { openResidentBriefSource } from './resident-brief-source.mjs';
import { protocolVersion } from './server.mjs';

test('same normal listener only admits resident handoff via configured host provenance', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'hub-normal-mcp-'));
  const dataPath = join(dir, 'data.json'), path = join(dir, 'intake.sqlite');
  const started = new Date().toISOString();
  const file = { schemaVersion: 1, revision: 1, seededAt: started, updatedAt: started,
    sourceNote: '', sourceThread: null, tasks: [], history: [] };
  await writeData(dataPath, file);
  const baseline = await loadData(dataPath);
  const projectId = 'project-test', taskId = 'task-test';
  const resident = { id: 'resident-test', kind: 'dot', projectId, taskIds: [] };
  const orchestrator = { id: 'orch-test', kind: 'agent', role: 'orchestrator', projectId, taskIds: [taskId] };
  const authenticate = req => req.headers.authorization === 'Bearer fixture-dot' ? resident :
    req.headers.authorization === 'Bearer fixture-orch' ? orchestrator :
    req.headers.authorization === 'Bearer fixture-other-orch' ? { ...orchestrator, id: 'other-orch' } : null;
  const resolveResidentPolicy = scope => ({ projectId: scope, residentId: resident.id, orchestratorId: orchestrator.id,
    grantRef: 'host-grant-test', notBeforeMs: 1, expiresAtMs: 100 });
  openOrchestratorBriefStore(path, { resolveStanding: () => null }, { create: true }).close();
  openResidentBriefSource(path, { authenticate, resolvePolicy: resolveResidentPolicy }, { create: true }).close();

  let hub = createServer(dataPath);
  const close = () => new Promise(resolve => hub.close(resolve));
  t.after(async () => { if (hub.listening) await close(); await rm(dir, { recursive: true, force: true }); });
  hub.listen(0, '127.0.0.1');
  await once(hub, 'listening');
  let origin = 'http://127.0.0.1:' + hub.address().port;
  assert.equal((await fetch(origin + '/mcp', { method: 'POST' })).status, 405);
  let queueLookups = 0;
  const launch = () => launchHeadlessMcp([], { dataPath, clock: () => 50, host: {
    projectId, action: GIT_PROFILE, authenticate, queue: Object.fromEntries(['status', 'dispatchRegisteredGit', 'readRegisteredGit', 'start', 'result'].map(key => [key, () => { queueLookups++; }])),
    readStandingTicket() { throw Error('Must not attempt dispatch during intake'); },
    readVerifiedRunner() { throw Error('Must not validate Runner during intake'); },
    intake: { path, resolveResidentPolicy },
  } });
  // Equivalent to a single opt-in /mcp branch on the ordinary Hub listener.
  const mount = entry => {
    const [normal] = hub.listeners('request');
    hub.removeListener('request', normal);
    hub.on('request', (req, res) => req.url === '/mcp' ? entry.handleRequest(req, res) : normal(req, res));
  };
  const entry = await launch();
  mount(entry);
  assert.equal((await fetch(origin + '/api/tasks')).status, 200);
  const brief = { projectId, commandId: 'brief-one', title: 'Verify research input', objective: 'Read fixed revision' };
  const req = { headers: { authorization: 'Bearer fixture-dot' } };
  const source = await entry.recordResidentBrief(req, brief);
  assert.equal(source.commandId, brief.commandId);
  assert.deepEqual(await entry.recordResidentBrief(req, brief), source);
  const name = 'hub_intake_orchestrator_brief';
  async function send(who, extra = {}, tool = name, args = brief) {
    return fetch(origin + '/mcp', {
      method: 'POST', headers: { Authorization: 'Bearer ' + who, 'Content-Type': 'application/json',
        'mcp-protocol-version': protocolVersion, 'mcp-method': 'tools/call', 'mcp-name': tool, ...extra },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: {
        name: tool, arguments: args, _meta: { 'io.modelcontextprotocol/protocolVersion': protocolVersion,
          'io.modelcontextprotocol/clientCapabilities': {} },
      } }),
    });
  }
  assert.equal((await send('fixture-dot')).status, 401);
  assert.equal((await send('fixture-orch', { Origin: 'https://browser.invalid' })).status, 403);
  const response = await send('fixture-orch');
  assert.equal(response.status, 200);
  const { result: { structuredContent } } = await response.json();
  assert.deepEqual(structuredContent, { receiptId: structuredContent.receiptId, projectId,
    state: 'pending', dispatchAuthorized: false });
  await close();
  hub = createServer(dataPath);
  const restarted = await launch();
  mount(restarted);
  hub.listen(0, '127.0.0.1');
  await once(hub, 'listening');
  origin = 'http://127.0.0.1:' + hub.address().port;
  assert.equal((await fetch(origin + '/api/tasks')).status, 200);
  const read = who => send(who, {}, 'hub_get_orchestrator_brief_receipt',
    { projectId, commandId: brief.commandId });
  const afterRestart = await (await read('fixture-orch')).json();
  assert.deepEqual(afterRestart.result?.structuredContent, structuredContent);
  assert.equal((await read('fixture-dot')).status, 401);
  const other = await (await read('fixture-other-orch')).json();
  assert.equal(other.error?.code, 1003);
  assert.equal(other.result, undefined);
  assert.deepEqual(await restarted.recordResidentBrief(req, brief), source);
  const retried = await (await send('fixture-orch')).json();
  assert.deepEqual(retried.result?.structuredContent, structuredContent);
  assert.equal(queueLookups, 0);
  assert.deepEqual(await loadData(dataPath), baseline);
});
