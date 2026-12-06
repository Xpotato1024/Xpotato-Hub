import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, readFile, rmdir, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { protocolVersion as dispatcherVersion } from './server.mjs';
import { createSession } from './stdio-readonly-session.mjs';

const entry = fileURLToPath(new URL('./stdio-readonly.mjs', import.meta.url));
const request = (id, method, params) => ({ jsonrpc: '2.0', id, method, ...(params === undefined ? {} : { params }) });
const initialize = protocolVersion => request(1, 'initialize', {
  protocolVersion, clientInfo: { name: 'fixture', version: '1.0' }, capabilities: {}
});
const initialized = { jsonrpc: '2.0', method: 'notifications/initialized' };
const list = id => request(id, 'tools/list');
const call = (id, name, args = {}) => request(id, 'tools/call', { name, arguments: args });
const listName = 'hub_tasks_list';

function launch(args, input = '') {
  const child = spawnSync(process.execPath, [entry, ...args], {
    shell: false, input, encoding: 'utf8', timeout: 10_000, maxBuffer: 1024 * 1024
  });
  assert.ifError(child.error);
  assert.equal(child.signal, null);
  return child;
}

function replies(child) {
  assert.equal(child.status, 0, child.stderr);
  assert.equal(child.stderr, '');
  assert.ok(child.stdout.endsWith('\n'));
  return child.stdout.trimEnd().split('\n').map(line => {
    const message = JSON.parse(line);
    assert.equal(message.jsonrpc, '2.0');
    assert.ok(Object.hasOwn(message, 'id'));
    assert.notEqual(Object.hasOwn(message, 'error'), Object.hasOwn(message, 'result'));
    return message;
  });
}

function asLines(...messages) {
  return messages.map(message => JSON.stringify(message)).join('\n') + '\n';
}

async function makeFixture(t) {
  const directory = await mkdtemp(join(tmpdir(), 'hub-stdio-readonly-'));
  const path = join(directory, 'fixture with spaces.json');
  const contents = 'invalid JSON containing private-fixture-marker';
  t.after(async () => {
    try { await unlink(path); } finally { await rmdir(directory); }
  });
  await writeFile(path, contents);
  return { directory, path, contents };
}

test('CLI fails before reading stdin when explicit configuration is invalid', async t => {
  const { directory, path } = await makeFixture(t);
  const cases = [
    [],
    ['--data', path],
    ['--task-id', 'allowed-one'],
    ['--data', 'relative.json', '--task-id', 'allowed-one'],
    ['--data', join(directory, 'missing.json'), '--task-id', 'allowed-one'],
    ['--data', directory, '--task-id', 'allowed-one'],
    ['--data', path, '--task-id', '*'],
    ['--data', path, '--task-id', '   '],
    ['--data', path, '--task-id', 'allowed-one', '--token', 'unused'],
    ['--data', path, '--data', path, '--task-id', 'allowed-one']
  ];
  for (const args of cases) {
    const child = launch(args, asLines(request(3, 'ping')));
    assert.equal(child.status, 1, JSON.stringify(args));
    assert.equal(child.stdout, '');
    assert.match(child.stderr, /Usage:/);
  }
});

test('child negotiates MCP versions, gates tools, and contains transport and storage errors', async t => {
  const { path, contents } = await makeFixture(t);
  const args = ['--data', path, '--task-id', 'allowed-one', '--task-id', 'allowed-two'];
  const child = launch(args, asLines(
    initialized, list(2), request(3, 'ping'), initialize('2025-06-18'), list(4),
    request(5, 'notifications/initialized'), list(6), initialized, list(7),
    request(8, 'events/list'), call(9, 'hub_execution_claim'), call(10, 'hub_task_get', { taskId: 'allowed-one' }),
    call(11, listName, { taskId: 'outside' }), call(12, listName, null),
    call(undefined, listName), call(13, listName)
  ) + '{\n' + 'x'.repeat(64 * 1024 + 1) + '\n' + asLines([], request(14, 'ping')));
  const messages = replies(child);
  assert.deepEqual(messages.map(message => message.id), [2, 3, 1, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, null, null, null, 14]);
  const byId = new Map(messages.filter(message => message.id !== null).map(message => [message.id, message]));
  for (const id of [2, 4, 6]) assert.equal(byId.get(id).error.code, -32002);
  assert.deepEqual(byId.get(3).result, {});
  assert.equal(byId.get(1).result.protocolVersion, '2025-06-18');
  assert.deepEqual(byId.get(1).result.capabilities, { tools: {} });
  assert.equal(byId.get(5).error.code, -32601);
  const tools = byId.get(7).result.tools;
  assert.deepEqual(tools.map(tool => tool.name), [listName]);
  assert.deepEqual(tools[0].annotations, { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false });
  assert.equal(byId.get(8).error.code, -32601);
  for (const id of [9, 10, 11, 12]) assert.equal(byId.get(id).error.code, -32602);
  assert.equal(byId.get(13).result.isError, true);
  assert.doesNotMatch(child.stdout, /private-fixture-marker/);
  assert.deepEqual(messages.filter(message => message.id === null).map(message => message.error.code), [-32700, -32700, -32600]);
  assert.deepEqual(byId.get(14).result, {});
  assert.equal(await readFile(path, 'utf8'), contents);

  for (const version of ['2025-11-25', '2099-01-01']) {
    const [response] = replies(launch(args, asLines(initialize(version))));
    assert.equal(response.result.protocolVersion, '2025-11-25');
  }
});

test('successful dispatcher results expose only scoped IDs and execution states', async () => {
  const calls = [];
  const receive = createSession({
    taskIds: ['allowed-one', 'allowed-two'],
    async dispatch(message, actor) {
      calls.push({ message, actor });
      return { result: {
        isError: false,
        content: [{ type: 'text', text: 'raw-secret' }],
        structuredContent: { revision: 12, tasks: [
          { task: { id: 'allowed-one', title: 'private title' }, execution: { runs: ['private-run'] }, executionState: 'waiting' },
          { task: { id: 'outside' }, executionState: 'running' },
          { task: { id: 'allowed-two' }, executionState: 'unregistered' }
        ] }
      } };
    }
  });
  await receive(initialize('2025-11-25'));
  assert.equal(await receive(initialized), undefined);
  await receive(call(2, 'hub_tasks_list', { q: 'private' }));
  await receive(call(3, 'hub_task_get', { taskId: 'allowed-one' }));
  await receive(call(4, 'hub_tasks_list', JSON.parse('{"__proto__":{}}')));
  const response = await receive(request('scoped', 'tools/call', {
    name: listName, _meta: { 'io.modelcontextprotocol/protocolVersion': 'untrusted' }
  }));
  assert.deepEqual(calls, [{
    actor: { id: 'local-stdio-readonly', kind: 'agent', taskIds: ['allowed-one', 'allowed-two'] },
    message: request('scoped', 'tools/call', {
      name: listName,
      arguments: {},
      _meta: {
        'io.modelcontextprotocol/protocolVersion': dispatcherVersion,
        'io.modelcontextprotocol/clientCapabilities': {}
      }
    })
  }]);
  const expected = { tasks: [
    { id: 'allowed-one', executionState: 'waiting' },
    { id: 'allowed-two', executionState: 'unregistered' }
  ] };
  assert.deepEqual(response.result.structuredContent, expected);
  assert.deepEqual(response.result.content, [{ type: 'text', text: JSON.stringify(expected) }]);
  assert.equal(response.result.isError, false);
});
