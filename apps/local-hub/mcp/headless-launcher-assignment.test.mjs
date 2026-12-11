import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { Readable } from 'node:stream';
import test from 'node:test';
import { GIT_PROFILE } from '../../local-runner/git-contract.mjs';
import { createHeadlessMcp } from './headless-launcher.mjs';
import { protocolVersion } from './server.mjs';

const projectId = 'fixture-project';
const unused = () => assert.fail('tools/list must not use the ledger or authority readers');
const queue = Object.fromEntries(['dispatchRegisteredGit', 'readRegisteredGit', 'start', 'result', 'status']
  .map(method => [method, unused]));
const host = {
  projectId, action:GIT_PROFILE, queue, readStandingTicket:unused, readVerifiedRunner:unused,
  authenticate:() => ({projectId, kind:'agent', role:'orchestrator', id:'fixture-orchestrator', taskIds:['t']}),
};
const dataPath = resolve('unused-assignment-ledger.json');
const assignmentSources = {readRoster:unused, readPlan:unused, readObservation:unused};

async function listTools(hostOptions, visibleProjectIds) {
  const {handleRequest} = createHeadlessMcp({dataPath, host:{...host, ...hostOptions}, visibleProjectIds});
  const method = 'tools/list';
  const req = Readable.from([Buffer.from(JSON.stringify({jsonrpc:'2.0', id:1, method, params:{_meta:{
    'io.modelcontextprotocol/protocolVersion':protocolVersion, 'io.modelcontextprotocol/clientCapabilities':{},
  }}}))]);
  Object.assign(req, {url:'/mcp', method:'POST', socket:{localPort:1234, remoteAddress:'127.0.0.1'}, headers:{
    host:'127.0.0.1:1234', 'content-type':'application/json', 'mcp-protocol-version':protocolVersion, 'mcp-method':method,
  }});
  req.rawHeaders = Object.entries(req.headers).flat();
  let response;
  await handleRequest(req, {writeHead:status => assert.equal(status, 200), end:body => {response = JSON.parse(body);}});
  return response.result.tools.map(tool => tool.name);
}

test('ordinary host exposes the existing readiness tool only with a visible project and configured source', async () => {
  const bare = await listTools({}, [projectId]);
  assert.ok(!bare.includes('hub_assignment_readiness'));
  assert.deepEqual(await listTools({assignmentSources}, []), bare);
  assert.deepEqual((await listTools({assignmentSources}, [projectId])).filter(name => !bare.includes(name)),
    ['hub_assignment_readiness']);
});

test('ordinary host rejects incomplete or competing assignment source configurations', () => {
  assert.throws(() => createHeadlessMcp({dataPath, host:{...host, assignmentSources:{readRoster:unused}}}), TypeError);
  assert.throws(() => createHeadlessMcp({dataPath, host:{...host, assignmentSources, readAssignmentSnapshot:unused}}), TypeError);
});
