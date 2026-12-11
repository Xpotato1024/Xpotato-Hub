import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomBytes, X509Certificate } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openResidentBriefSource } from '../mcp/resident-brief-source.mjs';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { openHub } from '../../local-runner/storage.mjs';
import { createFixedGitRunnerServer, createRunnerServer, runnerRequest } from '../../local-runner/transport.mjs';
import { sumBrief } from '../../local-runner/protocol.mjs';
import { GIT_PROFILE } from '../../local-runner/git-contract.mjs';
import { execute, loadData, localProjectId, writeData } from '../storage/store.mjs';
import { readAssignmentReadiness } from '../mcp/assignment-readiness.mjs';
import { createAssignmentSnapshotReader } from '../mcp/assignment-snapshot.mjs';
import { createMCPServer, protocolVersion } from '../mcp/server.mjs';
import { createServer as createViewer } from '../server.mjs';
import { createTailnetTaskProxy } from '../tailnet-task-edit-proxy.mjs';
import { request } from 'node:http';
import { createRegisteredRunnerDispatch } from './registered-runner-dispatch.mjs';
import { openOrchestratorBriefStore } from '../orchestrator-intake.mjs';
import { launchHeadlessMcp } from '../mcp/stdio-readonly.mjs';

const openssl = process.env.HUB_PILOT_OPENSSL ?? 'openssl';
function cert() {
  const certPair = spawnSync(openssl, ['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:P-256',
    '-noenc', '-days', '1', '-subj', '/CN=handoff-fixture', '-addext', 'subjectAltName=IP:127.0.0.1',
    '-keyout', '-', '-out', '-'], { encoding: 'utf8' });
  assert.equal(certPair.status, 0, certPair.error?.message ?? certPair.stderr);
  return {
    key: certPair.stdout.match(/-----BEGIN PRIVATE KEY-----[\s\S]+?-----END PRIVATE KEY-----/u)[0],
    cert: certPair.stdout.match(/-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----/u)[0],
  };
}

test('headless standing ticket persists one Runner assignment across a lost acknowledgement, then gates real wire start', {
  skip: spawnSync(openssl, ['version'], { stdio: 'ignore' }).status !== 0 && 'OpenSSL is required for synthetic certificates',
}, async t => {
  const temp = await mkdtemp(join(tmpdir(), 'registered-handoff-'));
  const dataPath = join(temp, 'data.json'), dbPath = join(temp, 'runner.sqlite');
  let hub = openHub(dbPath), server, ordinaryServer, mcp, headless, viewer, proxy, controller, residentSource;
  t.after(async () => {
    for (const listener of [server, ordinaryServer, mcp, headless, proxy, viewer]) if (listener?.listening) await new Promise(resolve => listener.close(resolve));
    hub.close();
    residentSource?.close();
    await rm(temp, { recursive: true, force: true });
  });
  const at = new Date().toISOString(), taskId = 'research-task', project = 'Research';
  await writeData(dataPath, {
    schemaVersion: 1, revision: 1, seededAt: at, updatedAt: at, sourceNote: 'synthetic', sourceThread: null, history: [],
    tasks: [{ id: taskId, project, title: 'Check pinned research checkout', status: '準備済', nextAction: 'Verify input revision',
      owner: 'fixture', deadline: null, updatedAt: at, verifiedAt: null, sourceUrl: null, progressThread: null,
      progressRef: null, notes: '', completionNote: '' }],
  });
  viewer = createViewer(dataPath);
  const loadedViewer = once(viewer, 'listening');
  viewer.listen(0, '127.0.0.1');
  await loadedViewer;
  const publicOrigin = 'https://hub.tailfixture.ts.net:48443';
  const ownerLogin = 'owner@example.invalid';
  proxy = createTailnetTaskProxy({publicOrigin, ownerLogin, backendPort:viewer.address().port});
  const loadedProxy = once(proxy, 'listening');
  proxy.listen(0, '127.0.0.1');
  await loadedProxy;
  const detail = (owner = true, id = taskId) => new Promise((resolve, reject) => {
    const req = request({host:'127.0.0.1', port:proxy.address().port, path:'/api/tasks?id=' + id,
      headers:{Host:new URL(publicOrigin).host, ...(owner ? {'Tailscale-User-Login':ownerLogin} : {})}}, async res => {
      let body = '';
      for await (const chunk of res) body += chunk;
      resolve({status:res.statusCode, body:body ? JSON.parse(body) : null});
    });
    req.on('error', reject);
    req.end();
  });
  assert.equal((await detail()).body.latestRun, undefined);
  const actor = { id: 'registered-orch', role: 'orchestrator', kind: 'agent', projectId: localProjectId(project), taskIds: [taskId], allowedEnvironments: ['LLM-01'] };
  const op = async (operation, fields, principal) => {
    const { revision } = await loadData(dataPath);
    return execute(dataPath, { taskId, revision, commandId: `command-${revision}`, reason: 'fixture', operation, ...fields }, principal);
  };
  const policy = { environment: 'LLM-01', scope: 'git-preflight-readonly', approvalRef: 'standing-approval',
    executionApproved: true, authorizedKinds: ['agent'], nextAction: 'Verify input revision' };
  // Existing initial project setup only; orchestrator cannot issue its own grant.
  await assert.rejects(op('register', policy, actor), { status: 403 });
  await op('register', policy);
  const readinessName = 'hub_assignment_readiness';
  const repoId = 'fixture-repo';
  const runnerId = 'fixture-runner';
  const rosterActorId = 'scheduled-research';
  const {projectId} = actor;
  const planned = {projectId,repoId,revision:'fixture-input-v1',scope:policy.scope,intent:'preflight',role:'research'};
  const plan = Object.freeze([Object.freeze({id:taskId,...planned,status:'planned',dependencyIds:Object.freeze([]),
    plan:Object.freeze({...planned,taskId,executionApproved:true,approvalRef:policy.approvalRef,intentRef:'fixture-brief'})})]);
  const observedAt = Date.now();
  const validUntilMs = observedAt + 60_000;
  const sources = new Map();
  const publishSources = revision => sources.set(revision, Object.freeze({
    roster:[{id:rosterActorId,runnerId,roles:['research'],capacity:1,estimatedMinutes:{research:1},
      scopes:[{repoId,scope:policy.scope,role:'research'}]}],
    plan,
    observation:[{id:rosterActorId,projectId,runnerId,status:'active',heartbeatMs:observedAt,inUse:0}],
  }));
  let readinessNow = observedAt;
  const readSource = key => ({projectId: selectedProject, revision, taskIds}) => {
    const source = sources.get(revision);
    if (!source || selectedProject !== projectId || taskIds.length !== 1 || taskIds[0] !== taskId) return null;
    return Object.freeze({projectId,revision,validUntilMs,value:source[key],
      current:async () => (await loadData(dataPath)).revision === revision && sources.get(revision) === source});
  };
  const readFreshSnapshot = createAssignmentSnapshotReader({projectId,clock:() => readinessNow,
    readRoster:readSource('roster'),readPlan:readSource('plan'),readObservation:readSource('observation')});
  let replacePlanAfterRead = false;
  const readAssignmentSnapshot = async selector => {
    const snapshot = await readFreshSnapshot(selector);
    if (replacePlanAfterRead) {
      const source = sources.get(selector.revision);
      const [row] = source.plan;
      const revision = 'fixture-input-v2';
      sources.set(selector.revision, Object.freeze({...source,plan:Object.freeze([
        Object.freeze({...row,revision,plan:Object.freeze({...row.plan,revision})}),
      ])}));
    }
    return snapshot;
  };
  const orchestratorToken = randomBytes(24).toString('hex'), workerToken = randomBytes(24).toString('hex');
  const outsideToken = randomBytes(24).toString('hex');
  mcp = createMCPServer({ dataPath, registeredDispatch: { submit: (...args) => controller.submit(...args), readStatus: (...args) => controller.readStatus(...args) },
    assignmentReadiness:principal=>readAssignmentReadiness({dataPath, projectId:actor.projectId, principal,
      readSnapshot:readAssignmentSnapshot,clock:() => readinessNow}),
    async authenticate(req) {
      if (req.headers.authorization === `Bearer ${orchestratorToken}`) return actor;
      if (req.headers.authorization === `Bearer ${workerToken}`) return { ...actor, id: 'ordinary-worker', role: 'worker' };
      if (req.headers.authorization === `Bearer ${outsideToken}`) return { ...actor, id: 'outside-orch', taskIds: ['other-task'] };
      return null;
    } });
  const mcpListening = once(mcp, 'listening');
  mcp.listen(0, '127.0.0.1');
  await mcpListening;
  let id = 0;
  async function invoke(name, args, token = orchestratorToken, endpoint = mcp, extraHeaders = {}) {
    const response = await fetch(`http://127.0.0.1:${endpoint.address().port}/mcp`, {
      method: 'POST', headers: { ...extraHeaders, Authorization: `Bearer ${token}`, 'Content-Type': 'application/json',
        'mcp-protocol-version': protocolVersion, 'mcp-method': 'tools/call', 'mcp-name': name },
      body: JSON.stringify({ jsonrpc: '2.0', method: 'tools/call', id: ++id,
        params: { name, arguments: args, _meta: { 'io.modelcontextprotocol/protocolVersion': protocolVersion,
          'io.modelcontextprotocol/clientCapabilities': {} } } }),
    });
    return response.json();
  }
  const beforeReadyRead = await loadData(dataPath);
  assert.equal(beforeReadyRead.revision, 2);
  publishSources(beforeReadyRead.revision);
  const unavailable = {status:'unavailable',tasks:[],dispatchAuthorized:false};
  readinessNow = validUntilMs;
  assert.deepEqual((await invoke(readinessName, {})).result.structuredContent, unavailable);
  readinessNow = observedAt;
  replacePlanAfterRead = true;
  assert.deepEqual((await invoke(readinessName, {})).result.structuredContent, unavailable);
  assert.equal(sources.get(beforeReadyRead.revision).plan[0].revision, 'fixture-input-v2');
  replacePlanAfterRead = false;
  publishSources(beforeReadyRead.revision);
  const readiness = (await invoke(readinessName, {})).result.structuredContent;
  assert.deepEqual(readiness, {status:'observed',revision:beforeReadyRead.revision,dispatchAuthorized:false,
    tasks:[{taskId,state:'candidate'}]});
  assert.deepEqual(await loadData(dataPath),beforeReadyRead);
  assert.deepEqual(hub.inspect().tasks,[]);
  const malformedPath = join(temp, 'malformed-readiness.json');
  const malformed = structuredClone(beforeReadyRead);
  for (const authorizedKinds of [undefined, null, 'agent', {}, ['agent', 'invalid']]) {
    malformed.workflow.items[0].authorizedKinds = authorizedKinds;
    await writeFile(malformedPath, JSON.stringify(malformed));
    assert.deepEqual(await readAssignmentReadiness({dataPath:malformedPath,projectId,principal:actor,
      readSnapshot:readAssignmentSnapshot,clock:() => readinessNow}), unavailable);
  }
  const claimReply = await invoke('hub_execution_claim', { taskId:readiness.tasks[0].taskId, revision: readiness.revision,
    commandId: 'claim-live-mcp', reason: 'registered headless orchestrator' });
  const { result: { structuredContent: { receipt: { runId, fence } } } } = claimReply;
  const claimedRevision = (await loadData(dataPath)).revision;
  assert.equal(claimedRevision, beforeReadyRead.revision + 1);
  publishSources(claimedRevision);
  assert.deepEqual((await detail()).body.latestRun, {state:'claimed'});
  assert.deepEqual(await detail(false), {status:403,body:null});
  assert.deepEqual(await detail(true, 'outside-task'), {status:404,body:null});
  const client = cert(), tls = cert();
  const x509 = new X509Certificate(client.cert);
  const identity = { fingerprint: x509.fingerprint256, validFrom: Date.parse(x509.validFrom), validTo: Date.parse(x509.validTo) };
  hub.join(identity, hub.invite(runnerId).token);
  hub.approve(runnerId, identity.fingerprint);
  hub.approveGit(runnerId, identity.fingerprint, repoId);
  const candidate = {
    ticketId: 'approved-ticket', planVersion: 3, projectId: localProjectId(project), taskId, actorId: actor.id,
    approvalRef: policy.approvalRef, environment: policy.environment, scope: policy.scope, intentRef: 'frozen-brief-v3',
    runId, fence, runnerId, fingerprint: identity.fingerprint, repoId, expectedSha: 'b'.repeat(40), profile: GIT_PROFILE,
  };
  let standing = true;
  let standingRole = actor.role;
  const approved = { principal: actor, ticket: { binding: structuredClone(candidate), expiresAtMs: Date.now() + 60_000 },
    planVersion: candidate.planVersion, intentRef: candidate.intentRef };
  const readStandingTicket = selector => standing && selector.projectId === candidate.projectId &&
    selector.taskId === taskId && selector.ticketId === candidate.ticketId
    ? { ...approved, principal: { ...approved.principal, role: standingRole } } : null;

  let lost = true;
  const lostQueue = { ...hub, dispatchRegisteredGit(...args) {
    const receipt = hub.dispatchRegisteredGit(...args);
    if (lost) { lost = false; throw new Error('fixture lost acknowledgement'); }
    return receipt;
  } };
  controller = createRegisteredRunnerDispatch({ dataPath, queue: lostQueue, readStandingTicket });
  const selection = { taskId, ticketId: candidate.ticketId };
  const submit = (args = selection, token = orchestratorToken) => invoke('hub_dispatch_registered_git', args, token);
  const statusTool = 'hub_registered_dispatch_status';
  const status = () => invoke(statusTool, {taskId});
  const executionReceipt = (state, reason) => ({taskId, kind:'fixed-git-preflight', state, ...(reason ? {reason} : {})});
  assert.deepEqual((await status()).result.structuredContent,executionReceipt('unrecorded','no-confirmed-dispatch'));
  assert.equal((await invoke(statusTool, {taskId}, outsideToken)).error.code,1003);
  assert.equal((await invoke(statusTool, {taskId}, workerToken)).error.code,-32602);
  assert.equal((await invoke(statusTool, {taskId,runnerId:'no'})).error.code,-32602);
  const beforeRejectedDispatches = await loadData(dataPath);
  const selfIssued = await submit({ ...selection, ticketId: 'self-issued' });
  assert.equal(selfIssued.error.code, 1003);
  assert.equal((await submit(selection, workerToken)).error.code, -32602);
  assert.equal((await submit(selection, outsideToken)).error.code, 1003);
  assert.equal((await submit({ ...selection, runnerId: 'unapproved-runner' })).error.code, -32602);
  assert.deepEqual(hub.inspect().tasks, []);
  assert.deepEqual(await loadData(dataPath), beforeRejectedDispatches);

  let wirePeer;
  const intakePath = join(temp, 'intake.sqlite');
  const brief = { projectId: candidate.projectId, commandId: 'intake-one', title: '  Verify pinned checkout ',
    objective: 'Check  revision' };
  const grant = { actorId: actor.id, projectId: brief.projectId, action: 'brief-intake', sourceRef: 'fixture-origin',
    grantRef: 'fixture-grant', notBeforeMs: Date.now() - 500, expiresAtMs: Date.now() + 60_000 };
  openOrchestratorBriefStore(intakePath, { resolveStanding: async () => null }, { create: true }).close();
  const residentToken = 'isolated-fixture-resident-authentication';
  const residentRequest = { headers: { authorization: 'Bearer ' + residentToken } };
  let residentPolicy = { ...grant, residentId: 'fixture-resident', orchestratorId: actor.id };
  function authenticate(req) {
    if (req.headers.authorization === 'Bearer ' + orchestratorToken) return { ...actor, projectId: candidate.projectId };
    if (req.headers.authorization === 'Bearer ' + outsideToken) return { ...actor, projectId: 'wrong-project' };
    if (req.headers.authorization === residentRequest.headers.authorization)
      return { id: 'fixture-resident', kind: 'dot', projectId: candidate.projectId, taskIds: [] };
    return null;
  }
  const openResidentSource = options => openResidentBriefSource(intakePath, {
    authenticate, resolvePolicy: async () => residentPolicy,
  }, options);
  residentSource = openResidentSource({ create: true });
  const scopedHost = {
    projectId: candidate.projectId, action: GIT_PROFILE, queue: lostQueue, readStandingTicket, authenticate, readAssignmentSnapshot,
    intake: { path: intakePath, resolveStanding: selector => residentSource.resolveStanding(selector) },
    readVerifiedRunner: runner => runner === runnerId ? wirePeer : null,
  };
  await assert.rejects(launchHeadlessMcp(['--enable'], { dataPath, host: scopedHost }), /CLI options/);
  await assert.rejects(launchHeadlessMcp([], { dataPath, host: { ...scopedHost, action: 'arbitrary' } }), /host is required/);
  const launched = await launchHeadlessMcp([], { dataPath, host: scopedHost });
  headless = launched.server;
  const headlessListening = once(headless, 'listening');
  headless.listen(0, '127.0.0.1');
  await headlessListening;
  const hostCall = (name, args, token, headers) => invoke(name, args, token, headless, headers);
  assert.equal((await hostCall('hub_dispatch_registered_git', selection, outsideToken)).error, 'Unauthorized');
  assert.equal((await hostCall('hub_dispatch_registered_git', selection, undefined,
    { Origin: 'https://fixture.invalid' })).error, 'fixture loopback only; browser origin denied');
  assert.equal((await hostCall('hub_execution_claim', {})).error.code, -32602);
  const afterClaimReadiness = (await hostCall(readinessName, {})).result.structuredContent;
  assert.deepEqual(afterClaimReadiness, {status:'observed',revision:claimedRevision,dispatchAuthorized:false,
    tasks:[{taskId,state:'unknown',reason:'readiness-unconfirmed'}]});
  assert.deepEqual((await hostCall(statusTool,{taskId})).result.structuredContent,
    executionReceipt('unrecorded','no-confirmed-dispatch'));
  assert.equal((await hostCall('hub_dispatch_registered_git', selection)).error.code, 1003);
  assert.deepEqual(await loadData(dataPath), beforeRejectedDispatches);
  assert.deepEqual(hub.inspect().tasks, []);
  const briefTool = 'hub_intake_orchestrator_brief';
  assert.equal((await hostCall(briefTool, { ...brief, projectId: 'other-project' })).error.code, 1003);
  assert.equal((await hostCall(briefTool, { ...brief, commandId: 'without-grant' })).error.code, 1003);
  assert.equal((await hostCall(briefTool, { ...brief, runnerId: 'no' })).error.code, -32602);
  const receiptTool = 'hub_get_orchestrator_brief_receipt';
  const receiptSelector = { projectId: brief.projectId, commandId: brief.commandId };
  assert.ok((await hostCall(receiptTool, receiptSelector)).error);
  assert.equal((await hostCall(receiptTool, receiptSelector, outsideToken)).error, 'Unauthorized');
  assert.equal((await hostCall(receiptTool, { ...receiptSelector, projectId: 'outside' })).error.code, 1003);
  assert.equal((await hostCall(receiptTool, { ...receiptSelector, taskId })).error.code, -32602);
  assert.equal((await hostCall(briefTool, { ...brief, objective: 'changed' })).error.code, 1003);
  await assert.rejects(residentSource.record({ headers: {} }, brief), { status: 403 });
  await assert.rejects(residentSource.record({ headers: { authorization: 'Bearer ' + orchestratorToken } }, brief), { status: 403 });
  await assert.rejects(residentSource.record(residentRequest, { ...brief, taskId }), { status: 400 });
  const savedSource = await residentSource.record(residentRequest, brief);
  assert.deepEqual(await residentSource.record(residentRequest, brief), savedSource);
  await assert.rejects(residentSource.record(residentRequest, { ...brief, objective: 'changed content' }), { status: 409 });
  residentSource.close();
  residentSource = openResidentSource();
  assert.equal((await hostCall(briefTool, brief, residentToken)).error, 'Unauthorized');
  assert.equal((await hostCall('hub_dispatch_registered_git', selection, residentToken)).error, 'Unauthorized');
  const replies = await Promise.all(Array.from({ length: 3 }, () => hostCall(briefTool, brief)));
  const receipt = replies[0].result.structuredContent;
  const count = new DatabaseSync(intakePath, { readOnly: true });
  try { assert.equal(count.prepare('SELECT count(*) AS n FROM intake_orchestrator_brief').get().n, 1); }
  finally { count.close(); }
  assert.ok(replies.every(reply => reply.result?.structuredContent?.receiptId === receipt.receiptId));
  assert.deepEqual((await hostCall(receiptTool, receiptSelector)).result.structuredContent, receipt);
  assert.deepEqual(receipt, { receiptId: receipt.receiptId, projectId: brief.projectId, state: 'pending',
    dispatchAuthorized: false });
  assert.deepEqual((await hostCall(briefTool, { ...brief, title: 'Verify pinned checkout' })).result.structuredContent,
    receipt);
  const currentPolicy = residentPolicy;
  residentPolicy = { ...currentPolicy, grantRef: 'replacement' };
  assert.equal((await hostCall(receiptTool, receiptSelector)).error.code, 1003);
  residentPolicy = null;
  assert.equal((await hostCall(receiptTool, receiptSelector)).error.code, 1003);
  residentPolicy = currentPolicy;
  assert.deepEqual((await hostCall(receiptTool, receiptSelector)).result.structuredContent, receipt);
  assert.deepEqual(await loadData(dataPath), beforeRejectedDispatches);
  assert.deepEqual(hub.inspect().tasks, []);

  ordinaryServer = createRunnerServer({ claim: (...args) => hub.claim(...args), status(peer) {
    const enrollment = hub.status(peer);
    if (enrollment.state === 'active') wirePeer = peer;
    return enrollment;
  }, isLegacyNonGitWork: (...args) => hub.isLegacyNonGitWork(...args),
    start: (...args) => hub.start(...args), result: (...args) => hub.result(...args) }, tls);
  await once(ordinaryServer.listen(0, '127.0.0.1'), 'listening');
  const sendOrdinary = (action, body) => runnerRequest({
    url: 'https://127.0.0.1:' + ordinaryServer.address().port, ...client, ca: tls.cert,
  }, action, body);
  let fixedControllerCalls = 0;
  const fixed = method => (...args) => { fixedControllerCalls++; return controller[method](...args); };
  server = createFixedGitRunnerServer({
    requireFixedEnrollment: (...args) => controller.requireFixedEnrollment(...args),
    claimRegistered: fixed('claimRegistered'), startRegistered: fixed('startRegistered'),
    resultRegistered: fixed('resultRegistered'),
  }, tls, fixed('withRunningObservation'));
  await once(server.listen(0, '127.0.0.1'), 'listening');
  const send = (action, body) => runnerRequest({
    url: 'https://127.0.0.1:' + server.address().port, ...client, ca: tls.cert,
  }, action, body);
  assert.equal((await sendOrdinary('status', {})).runner, runnerId);
  assert.equal(wirePeer.fingerprint, identity.fingerprint);
  standing = false;
  assert.equal((await hostCall('hub_dispatch_registered_git', selection)).error.code, 1003);
  assert.deepEqual(await loadData(dataPath), beforeRejectedDispatches);
  standing = true;

  controller = launched.controller;
  const interrupted = await hostCall('hub_dispatch_registered_git', selection);
  assert.match(interrupted.error.message, /fixture lost acknowledgement/);
  const ledger = await loadData(dataPath);
  const [prepared] = ledger.workflow.registeredGitHandoffs;
  assert.equal(prepared.state, 'pending');
  assert.deepEqual((await hostCall(statusTool,{taskId})).result.structuredContent,
    executionReceipt('pending','acceptance-unconfirmed'));
  assert.deepEqual(await loadData(dataPath),ledger);
  const workId = prepared.packet.workId;
  const queued = hub.readRegisteredGit(workId);
  assert.throws(() => hub.dispatchGit(runnerId, workId, repoId, candidate.expectedSha), { status: 400 });
  assert.equal(hub.inspect().tasks.length, 1);
  assert.equal(hub.claim(identity, undefined, GIT_PROFILE),null);
  assert.equal(await sendOrdinary('claim',{gitProfile:GIT_PROFILE}),null);
  assert.equal(hub.isLegacyNonGitWork(workId), false);
  assert.throws(() => hub.start(identity, workId, queued.attemptId), { status: 403 });

  hub.close();
  hub = openHub(dbPath);
  controller = createRegisteredRunnerDispatch({ dataPath, queue: hub, readStandingTicket });
  const dispatchReplies = await Promise.all(Array.from({ length: 3 }, () => submit()));
  const { result: { structuredContent: confirmed } } = dispatchReplies[0];
  for (const reply of dispatchReplies) assert.deepEqual(reply.result?.structuredContent, confirmed);
  assert.deepEqual(confirmed, { taskId, runId, fence, workId, attemptId: queued.attemptId, state: 'accepted' });
  assert.deepEqual((await submit()).result.structuredContent, confirmed);
  assert.equal(hub.inspect().tasks.length, 1);
  const unknownClient = cert();
  const callsBeforeUnknown = fixedControllerCalls;
  const unknown = (action,body) => runnerRequest({
    url:'https://127.0.0.1:' + server.address().port,...unknownClient,ca:tls.cert,
  },action,body);
  const assignmentIds = { workId, attemptId: queued.attemptId };
  const ordinaryResult = { ...assignmentIds, result:{status:'matched',headSha:candidate.expectedSha,dirty:false} };
  for(const [verb,body] of [
    ['claim',{gitProfile:GIT_PROFILE}], ['start',assignmentIds], ['result',ordinaryResult],
    ['observation',{action:'challenge',taskId,runId,fence,attemptId:queued.attemptId}],
  ]) await assert.rejects(unknown(verb,body),{status:403});
  assert.equal(fixedControllerCalls,callsBeforeUnknown);
  assert.equal(await sendOrdinary('claim',{gitProfile:GIT_PROFILE}),null);
  await assert.rejects(sendOrdinary('start',assignmentIds),{status:403});
  const readyData = await loadData(dataPath);
  assert.deepEqual((await status()).result.structuredContent,executionReceipt('accepted'));
  assert.deepEqual(await loadData(dataPath),readyData);
  assert.equal(readyData.workflow.registeredGitHandoffs.length, 1);
  const fabricated = await invoke('hub_execution_result', { taskId, revision: readyData.revision,
    commandId: 'fake-result', reason: 'does not prove Runner execution', runId, fence, outcome: 'success',
    summary: 'forged', evidenceUrls: [], nextAction: 'accept' });
  assert.equal(fabricated.error.code, 1003);
  assert.equal((await loadData(dataPath)).workflow.items[0].runs[0].result, null);

  let lostResult = true;
  const interruptedResultQueue = { ...hub, result(...args) {
    const saved = hub.result(...args);
    if (lostResult) { lostResult = false; throw new Error('fixture lost completed SQLite acknowledgement'); }
    return saved;
  } };
  controller = createRegisteredRunnerDispatch({ dataPath, queue: interruptedResultQueue, readStandingTicket });
  const claim = await send('claim', { gitProfile: GIT_PROFILE });
  assert.equal(claim.workId, workId);
  assert.equal(claim.attemptId, queued.attemptId);
  standing = false;
  await assert.rejects(send('start', { workId, attemptId: claim.attemptId }), { status: 403 });
  standing = true;
  const competingStarts = await Promise.allSettled(Array.from({ length: 3 }, () =>
    send('start', { workId, attemptId: claim.attemptId })));
  const acceptedStarts = competingStarts.filter(result => result.status === 'fulfilled');
  const refusedStarts = competingStarts.filter(result => result.status === 'rejected');
  assert.equal(acceptedStarts.length, 1);
  assert.ok(Number.isSafeInteger(acceptedStarts[0].value.startedAt));
  assert.equal(refusedStarts.length, 2);
  assert.deepEqual(refusedStarts.map(({ reason }) => reason.status), [409, 409]);
  await assert.rejects(send('start', { workId, attemptId: claim.attemptId }), { status: 409 });
  assert.deepEqual((await status()).result.structuredContent,executionReceipt('start-recorded'));
  // Bounded synthetic result delivery, not an actual provider/checkout launch.
  const payload = { workId, attemptId: claim.attemptId,
    result: { status: 'matched', headSha: candidate.expectedSha, dirty: false } };
  const beforeRevokedResult = await loadData(dataPath);
  standing = false;
  await assert.rejects(send('result', payload), { status: 403 });
  await assert.rejects(sendOrdinary('result', payload), { status: 403 });
  assert.throws(() => hub.result(identity,workId,claim.attemptId,payload.result),{status:403});
  assert.equal(hub.readRegisteredGit(workId).completedAt, null);
  assert.deepEqual(await loadData(dataPath), beforeRevokedResult);
  standing = true;
  await assert.rejects(send('result', { ...payload, result:{} }), { status: 400 });
  await assert.rejects(send('result', { ...payload, attemptId:'different-attempt' }), { status: 403 });
  assert.equal(hub.readRegisteredGit(workId).completedAt, null);
  assert.deepEqual(await loadData(dataPath), beforeRevokedResult);
  await assert.rejects(send('result', payload), { status: 500 });
  assert.ok(Number.isSafeInteger(hub.readRegisteredGit(workId).completedAt));
  assert.deepEqual((await status()).result.structuredContent,executionReceipt('result-pending','canonical-confirmation-pending'));
  assert.deepEqual(await loadData(dataPath), beforeRevokedResult);
  hub.close();
  hub = openHub(dbPath);
  controller = createRegisteredRunnerDispatch({ dataPath, queue: hub, readStandingTicket });
  standing = false;
  await assert.rejects(send('result', payload), { status: 403 });
  assert.deepEqual(await loadData(dataPath), beforeRevokedResult);
  standing = true;
  await assert.rejects(send('result', { ...payload, result: { ...payload.result, dirty: true } }), { status: 409 });
  assert.deepEqual(await loadData(dataPath), beforeRevokedResult);
  const result = await send('result', payload);
  assert.equal(result.attemptId, queued.attemptId);
  const committed = await loadData(dataPath);
  const recorded = (await status()).result.structuredContent;
  assert.deepEqual(recorded,executionReceipt('result-recorded'));
  for(const forbidden of [workId,queued.attemptId,candidate.expectedSha,runnerId,actor.id]){
    assert.ok(!JSON.stringify(recorded).includes(forbidden));
  }
  assert.deepEqual(await loadData(dataPath),committed);
  assert.equal((await invoke('hub_task_get', { taskId }, outsideToken)).error.code, 1003);
  const observed = (await invoke('hub_task_get', { taskId })).result.structuredContent;
  assert.equal(observed.task.status, '準備済');
  assert.equal(observed.executionState, 'verification');
  const [run] = observed.execution.runs;
  assert.equal(run.id, runId);
  assert.equal(run.fence, fence);
  assert.equal(run.result.outcome, 'success');
  const shown = (await detail()).body;
  assert.deepEqual(shown.latestRun, {state:'verification',registeredResult:'success',registeredResultKind:'matched'});
  assert.deepEqual(Object.keys(shown),['revision','task','latestRun']);
  assert.deepEqual(Object.keys(shown.task),['id','status','owner','nextAction']);
  for (const secret of [runId, confirmed.workId, confirmed.attemptId, candidate.expectedSha, grant.sourceRef]) {
    assert.ok(!JSON.stringify(shown).includes(secret));
  }
  assert.equal(run.review, undefined);
  assert.deepEqual(await send('result', payload), result);
  assert.deepEqual((await submit()).result.structuredContent, confirmed);
  assert.equal(hub.inspect().tasks.length, 1);
  standing = false;
  await assert.rejects(send('result', payload), { status: 403 });
  await assert.rejects(sendOrdinary('result', payload), { status: 403 });
  assert.throws(() => hub.result(identity,workId,claim.attemptId,payload.result),{status:403});
  assert.deepEqual((await status()).result.structuredContent,executionReceipt('blocked','authorization-unconfirmed'));
  assert.equal((await submit()).error.code, 1003);
  standing = true;
  controller = createRegisteredRunnerDispatch({ dataPath, queue: hub, readStandingTicket,
    clock: () => approved.ticket.expiresAtMs });
  await assert.rejects(send('result', payload), { status: 403 });
  assert.equal((await submit()).error.code, 1003);
  assert.equal((await loadData(dataPath)).revision, observed.revision);

  // Before registration shipped, this syntactically valid ID could identify
  // ordinary arithmetic. Recreate that persisted row before any claim.
  function seedOrdinaryWithReservedId(digit) {
    const id = 'handoff-' + digit.repeat(56);
    hub.dispatch(runnerId, 'legacy-before-upgrade-' + digit, sumBrief('17, 25'));
    const historical = new DatabaseSync(dbPath);
    try {
      historical.prepare('UPDATE tasks SET work_id = ? WHERE work_id = ?').run(id, 'legacy-before-upgrade-' + digit);
    } finally { historical.close(); }
    return id;
  }
  const rawLegacy = seedOrdinaryWithReservedId('8');
  const rawClaim = hub.claim(identity);
  assert.equal(rawClaim.workId, rawLegacy);
  assert.equal(hub.isLegacyNonGitWork(rawLegacy), true);
  assert.ok(Number.isSafeInteger(hub.start(identity, rawLegacy, rawClaim.attemptId).startedAt));
  assert.equal(hub.result(identity, rawLegacy, rawClaim.attemptId, { status: 'completed', answer: 42 }).workId, rawLegacy);

  const legacy = seedOrdinaryWithReservedId('9');
  const oldClaim = await sendOrdinary('claim', {});
  assert.equal(oldClaim.workId, legacy);
  assert.deepEqual(await sendOrdinary('start', { workId: legacy, attemptId: oldClaim.attemptId }),
    { startedAt: hub.inspect().tasks.find(task => task.workId === legacy).startedAt });
  const oldResult = await sendOrdinary('result', { workId: legacy, attemptId: oldClaim.attemptId,
    result: { status: 'completed', answer: 42 } });
  assert.equal(oldResult.workId, legacy);
  assert.equal((await loadData(dataPath)).revision, observed.revision);

  let resultAdapterCalls = 0;
  const trackedQueue = { ...hub, result(...args) { resultAdapterCalls++; return hub.result(...args); } };
  controller = createRegisteredRunnerDispatch({ dataPath, queue: trackedQueue, readStandingTicket });
  const sealed = await loadData(dataPath);
  standingRole = 'worker';
  await assert.rejects(send('result', payload), { status: 403 });
  assert.equal((await submit()).error.code, 1003);
  assert.equal(resultAdapterCalls, 0);
  assert.deepEqual(await loadData(dataPath), sealed);
  standingRole = actor.role;
  assert.deepEqual(await send('result', payload), result);
  assert.equal(resultAdapterCalls, 1);
  assert.deepEqual(await loadData(dataPath), sealed);
  const reconciled = await execute(dataPath, { taskId, revision: sealed.revision,
    operation: 'reconcile', commandId: 'reconcile-finished-fixture', reason: 'fixture',
    proof: 'Synthetic acknowledged prior result', retry: true, nextAction: 'Verify the replacement' });
  await assert.rejects(send('result', payload), { status: 403 });
  assert.equal((await submit()).error.code, 1003);
  assert.equal(resultAdapterCalls, 1);
  assert.deepEqual(await loadData(dataPath), reconciled.data);
  const next = await execute(dataPath, { taskId, revision: reconciled.data.revision, operation: 'claim',
    commandId: 'claim-replacement-fixture', reason: 'fixture', leaseMs: 60_000 }, actor);
  assert.notEqual(next.receipt.runId, runId);
  assert.ok(next.receipt.fence > fence);
  await assert.rejects(send('result', payload), { status: 403 });
  assert.equal((await submit()).error.code, 1003);
  assert.equal(resultAdapterCalls, 1);
  assert.deepEqual(await loadData(dataPath), next.data);

});
