import assert from 'node:assert/strict';
import {mkdtemp, readFile, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {Readable} from 'node:stream';
import test from 'node:test';
import {GIT_PROFILE} from '../../local-runner/git-contract.mjs';
import {createServer} from '../server.mjs';
import {execute, localProjectId, writeData} from '../storage/store.mjs';
import {createHeadlessMcp} from './headless-launcher.mjs';
import {protocolVersion} from './server.mjs';

async function call(server, name, args = {}, authorization = 'Bearer fixture') {
  const method = 'tools/call';
  const req = Readable.from([Buffer.from(JSON.stringify({jsonrpc:'2.0', id:1, method, params:{name, arguments:args,
    _meta:{'io.modelcontextprotocol/protocolVersion':protocolVersion, 'io.modelcontextprotocol/clientCapabilities':{}}}}))]);
  Object.assign(req, {url:'/mcp', method:'POST', socket:{localPort:1234, remoteAddress:'127.0.0.1'}, headers:{
    host:'127.0.0.1:1234', authorization, 'content-type':'application/json',
    'mcp-protocol-version':protocolVersion, 'mcp-method':method, 'mcp-name':name}});
  req.rawHeaders = Object.entries(req.headers).flat();
  let status;
  return new Promise((resolve, reject) => {
    const res = {setHeader() {}, writeHead:code => { status = code; },
      end:body => resolve({status, body:JSON.parse(body)})};
    Promise.resolve(server.listeners('request')[0](req, res)).catch(reject);
  });
}

test('mounted readiness rechecks the canonical issuer while a request is in flight', async t => {
  const root = await mkdtemp(join(tmpdir(), 'hub-assignment-runtime-'));
  t.after(() => rm(root, {recursive:true, force:true}));
  const dataPath = join(root, 'ledger.json');
  const at = '2026-01-01T00:00:00.000Z', project = 'Fixture', projectId = localProjectId(project);
  const taskId = 'ready-task', scope = 'repo-readonly', role = 'research', repoId = 'fixture-repo';
  await writeData(dataPath, {schemaVersion:1, revision:1, seededAt:at, updatedAt:at, sourceNote:'', sourceThread:null,
    tasks:[{id:taskId, project, title:'Fixture', status:'未確認', owner:'Fixture', nextAction:'Verify',
      deadline:null, updatedAt:at, verifiedAt:null, sourceUrl:null, progressThread:null, progressRef:null,
      notes:'', completionNote:''}], history:[]});
  await execute(dataPath, {taskId, revision:1, operation:'register', commandId:'fixture-register', reason:'fixture',
    environment:'LLM-01', scope, executionApproved:true, approvalRef:'fixture-approval', authorizedKinds:['agent'], nextAction:'Verify'},
    undefined, {now:at});
  const before = await readFile(dataPath);
  const denied = () => assert.fail('readiness must not access the queue or dispatch authority');
  const queue = Object.fromEntries(['dispatchRegisteredGit','readRegisteredGit','start','result','status'].map(key => [key, denied]));
  let now = Date.parse(at), current = true, suspend = false, entered, resume;
  const base = {projectId, repoId, revision:'fixture-v1', scope, intent:'fixture', role};
  const values = [
    [{id:'fixture-actor', runnerId:'fixture-runner', roles:[role], capacity:1, estimatedMinutes:{[role]:5},
      scopes:[{repoId, scope, role}]}],
    [{id:taskId, ...base, status:'planned', dependencyIds:[], plan:{...base, taskId,
      executionApproved:true, approvalRef:'fixture-approval', intentRef:'fixture'}}],
    [{id:'fixture-actor', projectId, runnerId:'fixture-runner', status:'active', heartbeatMs:now, inUse:0}],
  ];
  // This code-only issuer represents the embedding host's verified capabilities.
  const issue = index => async selector => {
    if (index === 1 && suspend) { entered(); await new Promise(resolve => { resume = resolve; }); }
    return {projectId, revision:selector.revision, validUntilMs:now + 1000, current:async () => current, value:values[index]};
  };
  const host = {projectId, action:GIT_PROFILE, queue, readStandingTicket:denied, readVerifiedRunner:denied,
    authenticate:req => req.headers.authorization === 'Bearer fixture' ?
      {id:'fixture-orchestrator', kind:'agent', role:'orchestrator', projectId, taskIds:[taskId]} : null,
    assignmentSources:{readRoster:issue(0), readPlan:issue(1), readObservation:issue(2)}};
  const authority = createHeadlessMcp({dataPath, host, visibleProjectIds:[projectId], clock:() => now});
  const server = createServer(dataPath, {handleHostedMcp:authority.handleHostedMcp});
  const readiness = 'hub_assignment_readiness', dispatchStatus = 'hub_registered_dispatch_status';
  async function readReadiness() {
    const {status, body} = await call(server, readiness);
    assert.equal(status, 200);
    return body.result.structuredContent;
  }
  assert.equal((await call(server, readiness, {}, '')).status, 401);
  const dispatch = await call(server, dispatchStatus, {taskId});
  assert.equal(dispatch.status, 200);
  assert.equal(dispatch.body.result.structuredContent.state, 'unrecorded');
  assert.equal((await call(server, dispatchStatus, {taskId:'unrelated-task'})).body.error.code, 1003);
  assert.deepEqual(await readReadiness(), {status:'observed', revision:2, dispatchAuthorized:false,
    tasks:[{taskId, state:'candidate'}]});
  for (const revoke of [() => {current = false;}, () => {now += 1000;}]) {
    current = true; suspend = true;
    const waiting = new Promise(resolve => { entered = resolve; });
    const pending = readReadiness();
    await waiting; revoke(); resume();
    assert.deepEqual(await pending, {status:'unavailable', tasks:[], dispatchAuthorized:false});
  }
  current = true; suspend = false; now += 120_000;
  assert.deepEqual((await readReadiness()).tasks,
    [{taskId, state:'unknown', reason:'readiness-unconfirmed'}]);
  assert.deepEqual(await readFile(dataPath), before);
});

test('observation and inert intake authority leave the hosted MCP route unmounted', async () => {
  const dataPath = join(tmpdir(), 'unused-ledger.json');
  const unused = () => assert.fail('an unmounted route must not use host authority');
  const projectId = 'fixture-project';
  const queue = Object.fromEntries(['dispatchRegisteredGit','readRegisteredGit','start','result','status'].map(key => [key, unused]));
  const host = {projectId, action:GIT_PROFILE, queue, authenticate:unused, readStandingTicket:unused,
    readVerifiedRunner:unused, workerObservation:{staleAfterMs:1000, challengeTtlMs:500}};
  for (const options of [
    {host},
    {host:{...host, intake:{path:dataPath, resolveStanding:unused}}},
    {host:{...host, readAssignmentSnapshot:unused}, visibleProjectIds:['unrelated-project']},
  ]) {
    const authority = createHeadlessMcp({dataPath, ...options});
    assert.equal(typeof authority.readWorkerObservation, 'function');
    assert.equal(authority.handleHostedMcp, undefined);
    const server = createServer(dataPath, {handleHostedMcp:authority.handleHostedMcp});
    assert.equal((await call(server, 'hub_registered_dispatch_status', {taskId:'unrelated-task'})).status, 405);
  }
  const resident = createHeadlessMcp({dataPath, host:{...host, intake:{path:dataPath, resolveResidentPolicy:unused}}});
  assert.equal(typeof resident.recordResidentBrief, 'function');
  assert.equal(typeof resident.handleHostedMcp, 'function');
});
