import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import http from 'node:http';
import { Duplex, PassThrough } from 'node:stream';
import test from 'node:test';
import { runInNewContext } from 'node:vm';
import { createPrivateHubIngress } from '../apps/local-hub/owner-codex-view.mjs';
import { codexLoginPath, createCodexLogin } from '../apps/local-hub/provider-codex-login.mjs';
import { createServer } from '../server.mjs';

const host = 'hub.fixture.ts.net';
const origin = `https://${host}`;
const owner = 'owner@example.invalid';
const ownerUserID = '9007199254740992';
const localAddress = '100.64.0.10';
const remoteAddress = '100.64.0.11';
const remotePort = 49152;
const target = { runnerId: 'fixture-runner', endpointId: 'fixture-endpoint', profileId: 'fixture-profile' };
const start = codexLoginPath + 'start';
const status = codexLoginPath + 'status';

function connect(server, localPort) {
  const incoming = new PassThrough();
  const outgoing = new PassThrough();
  const socket = Duplex.from({ readable: incoming, writable: outgoing });
  Object.assign(socket, { localPort, remoteAddress: '127.0.0.1', destroySoon: () => socket.end() });
  server.emit('connection', socket);
  return Object.assign(Duplex.from({ readable: outgoing, writable: incoming }), { setTimeout() {} });
}

function call(agent, port, path, headers, method = 'GET', body) {
  return new Promise((resolve, reject) => {
    const rawHeaders = Object.entries(headers).flatMap(([name, value]) => [value].flat().flatMap(line => [name, line]));
    const req = http.request({ host: '127.0.0.1', port, path, method, headers: rawHeaders, agent }, async res => {
      try {
        const chunks = [];
        for await (const chunk of res) chunks.push(chunk);
        resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks).toString() });
      } catch (error) { reject(error); }
    });
    req.on('error', reject);
    req.end(body);
  });
}

test('private Hub admits the daemon-identified owner to the protected Runner flow', async t => {
  const clock = () => 60000;
  const runner = { fingerprint: 'fixture', validTo: clock() + 600000 };
  let granted = true;
  let issued = 0;
  const login = createCodexLogin({
    target, clock, executionIdentity: 'fixture-owner-sid', codexHome: 'fixture-private-home',
    authorize: async () => granted ? clock() + 600000 : undefined,
    isRegistered: peer => peer === runner,
    issueIntent: () => ++issued === 1,
    claimIntent: peer => peer === runner,
  });
  t.after(() => login.close());
  const { profileToken } = await login.runner(runner, { state: 'probe' });
  await login.runner(runner, { state: 'ready', profileToken });
  const backendPort = 4317;
  const backend = createServer(undefined, { codexLogin: login });
  let admitServe = true;
  let verifierFails = false;
  let peerLogin = owner;
  let peerUserID = ownerUserID;
  let peerNode = { Addresses: [remoteAddress + '/32'] };
  // Run the fixed production lookup on every platform without contacting a real daemon.
  const platform = Object.getOwnPropertyDescriptor(process, 'platform');
  Object.defineProperty(process, 'platform', { ...platform, value: 'win32' });
  t.after(() => Object.defineProperty(process, 'platform', platform));
  t.mock.method(childProcess, 'execFile', (file, args, options, callback) => {
    assert.equal(file, 'C:\\Program Files\\Tailscale\\tailscale.exe');
    assert.deepEqual(args, ['--socket', '\\\\.\\pipe\\ProtectedPrefix\\Administrators\\Tailscale\\tailscaled',
      'whois', '--json', `${remoteAddress}:${remotePort}`]);
    assert.equal(options.timeout, 2000);
    if (verifierFails) return callback(new Error('fixture daemon failure'));
    callback(null, JSON.stringify({
      Node: { ...peerNode, User: JSON.rawJSON(peerUserID) },
      UserProfile: { LoginName: peerLogin, ID: JSON.rawJSON(peerUserID) },
    }));
  });
  const handler = await createPrivateHubIngress({
    origin, ownerLogin: owner, ownerUserID, localAddress, backendPort, bridge: { startCodexLogin: () => login },
  });
  const server = http.createServer(handler);
  server.on('connection', socket => {
    Object.assign(socket, { localAddress, remoteAddress, remotePort, encrypted: admitServe });
  });
  const port = 4318;
  const agent = new http.Agent();
  agent.createConnection = ({ port }) => connect(Number(port) === backendPort ? backend : server, Number(port));
  t.after(() => agent.destroy());
  const httpRequest = http.request;
  t.mock.method(http, 'request', (options, callback) => httpRequest({ agent, ...options }, callback));
  const request = (path, method, headers, body) =>
    call(agent, port, path, { Host: host, 'Tailscale-User-Login': owner, ...headers }, method, body);
  const post = (path, headers, body = target) => request(path, 'POST', {
    Origin: origin, 'Content-Type': 'application/json', 'Sec-Fetch-Site': 'same-origin', ...headers,
  }, JSON.stringify(body));
  const check = (result, expected) => {
    assert.equal(result.status, expected, result.body);
    assert.equal(result.headers['cache-control'], 'no-store');
    assert.equal(result.headers['access-control-allow-origin'], undefined);
    assert.equal(result.headers['set-cookie'], undefined);
    return result;
  };

  for (const path of ['/project/', '/project/ui/project-filter.mjs']) check(await request(path), 200);
  peerLogin = 'reader@example.invalid';
  check(await request('/project/'), 200);
  check(await post(start), 403); // The request helper supplies a forged owner header.
  check(await post(status), 403);
  peerLogin = 'OWNER@example.invalid';
  check(await post(start), 403);
  peerLogin = null;
  check(await request('/project/'), 403);
  check(await post(start), 403);
  peerLogin = owner;
  peerUserID = '9007199254740993'; // Same login and indistinguishable as a JS Number.
  check(await post(start), 403);
  peerUserID = ownerUserID;
  peerNode = { Addresses: ['100.64.0.12/32'] };
  check(await post(start), 403);
  peerNode = { Addresses: [remoteAddress + '/32'], Tags: ['tag:fixture'] };
  check(await post(start), 403);
  peerNode = { Addresses: [remoteAddress + '/32'] };
  check(await request('/management', 'GET', { 'Tailscale-User-Login': [] }), 200);
  check(await request('/management', 'GET', { 'Tailscale-User-Login': ['fake', 'duplicate'] }), 200);
  for (const headers of [
    { 'Tailscale-Funnel-Request': '?1' },
    { Host: ['other.fixture.ts.net', host] },
    { Host: 'localhost', 'X-Forwarded-Host': host },
    { Origin: 'https://other.fixture.ts.net' },
    { Origin: [origin, origin] },
    { 'Sec-Fetch-Site': 'cross-site' },
  ]) {
    assert.equal(check(await request('/management', 'HEAD', headers), 403).headers['x-hub-local-management'], undefined);
    check(await request('/management', 'GET', headers), 403);
    check(await post(start, headers), 403);
    check(await post(status, headers), 403);
  }
  admitServe = false;
  const forgedProxyHeaders = { 'X-Forwarded-Proto': 'https', 'X-Forwarded-Host': host, 'X-Hub-Owner': 'true' };
  check(await request('/management', 'HEAD', forgedProxyHeaders), 403);
  check(await post(start, forgedProxyHeaders), 403);
  check(await post(status, forgedProxyHeaders), 403);
  check(await call(agent, backendPort, start, {
    Host: `127.0.0.1:${backendPort}`,
    ...forgedProxyHeaders, 'Tailscale-User-Login': owner, Origin: `http://127.0.0.1:${backendPort}`,
    'Content-Type': 'application/json',
  }, 'POST', JSON.stringify(target)), 401);
  admitServe = true;
  verifierFails = true;
  check(await post(start), 403);
  verifierFails = false;
  assert.equal(issued, 0);
  assert.equal(check(await request('/management', 'HEAD'), 200).headers['x-hub-local-management'], 'available');
  const page = check(await request('/management'), 200);
  assert.match(page.body, /data-runner-id="fixture-runner"/u);
  assert.doesNotMatch(page.body, /management-codex-owner|fixture-owner-sid|fixture-private-home|\/management\/schedules/u);
  for (const path of ['/management/schedules', '/management.mjs', start + '?x=1', codexLoginPath + 'cancel']) {
    check(await request(path), 404);
    check(await post(path), 403);
  }
  for (const path of ['/api/tasks', '/api/local/schedules', '/api/local/runner-management', '/runner/v1/status']) {
    check(await post(path), 403);
  }
  check(await request(start), 405);
  check(await request(start, 'OPTIONS'), 405);
  check(await post(start, { Origin: [] }), 403);
  check(await post(start, { 'Sec-Fetch-Site': 'none' }), 403);
  check(await post(start, { 'Content-Type': 'text/plain' }), 403);
  check(await post(start, {}, { ...target, profileId: 'different' }), 403);
  check(await post(start, {}, { ...target, owner: true }), 400);

  const script = check(await request('/management/codex-login.mjs'), 200);
  const button = { disabled: true };
  const startForm = { querySelector: () => button, addEventListener(_event, listener) { this.submit = listener; } };
  const code = { parentElement: {}, textContent: '' };
  const form = { dataset: target, querySelector: selector => selector === 'code' ? code : {} };
  const requests = [];
  runInNewContext(script.body, {
    document: { getElementById: id => ({
      'management-codex-login': form, 'management-codex-start': startForm,
    })[id] },
    window: { addEventListener() {} },
    AbortController, clearTimeout() {}, setTimeout() {},
    fetch(path, options) {
      assert.equal(options.method, 'POST');
      assert.equal(options.cache, 'no-store');
      assert.equal(options.headers.Authorization, undefined);
      assert.deepEqual(JSON.parse(options.body), target);
      const pending = post(path, options.headers, target).then(result => JSON.parse(check(result, 200).body));
      requests.push([path, pending]);
      return pending.then(payload => ({ ok: true, json: () => payload }));
    },
  });
  async function uiResponse(path) {
    const [requested, pending] = requests.shift();
    assert.equal(requested, path);
    const result = await pending;
    await new Promise(resolve => setImmediate(resolve));
    return result;
  }
  assert.deepEqual(await uiResponse(status), { state: 'idle' });
  assert.equal(button.disabled, false);
  startForm.submit({ preventDefault() {} });
  assert.deepEqual(await uiResponse(start), { state: 'queued' });
  assert.equal(issued, 1);
  const { attemptId } = await login.runner(runner, { state: 'ready', profileToken });
  await login.runner(runner, { attemptId, state: 'waiting', expiresAt: clock() + 10000, code: 'FIXTURE-123' });
  assert.match(check(await post(status), 200).body, /FIXTURE-123/u);
  peerLogin = null;
  assert.doesNotMatch(check(await post(status), 403).body, /FIXTURE-123/u);
  peerLogin = owner;
  granted = false;
  assert.doesNotMatch(check(await post(status), 403).body, /FIXTURE-123/u);
  check(await post(start), 403);
});

test('ingress handler requires a private HTTPS origin, explicit owner, Tailnet IPv4 and registered login', async () => {
  const bridge = { startCodexLogin() { throw new Error('unexpected bridge call'); } };
  const options = { origin, localAddress, ownerLogin: owner, ownerUserID, backendPort: 4317, bridge };
  for (const override of [
    { origin: 'http://' + host }, { origin: origin + ':80' }, { origin: origin + '/' },
    { origin: 'https://fixture.example.invalid' }, { ownerLogin: undefined }, { ownerLogin: 'owner,second' },
    { ownerUserID: undefined }, { ownerUserID: 123 },
    { localAddress: '127.0.0.1' }, { bridge: undefined },
  ]) await assert.rejects(createPrivateHubIngress({ ...options, ...override }), TypeError);
  await assert.rejects(createPrivateHubIngress({ ...options, bridge: { startCodexLogin() {} } }),
    /Registered Codex login is unavailable/u);
});

test('the opt-in startup exits before binding or spawning a daemon command without interface enforcement', () => {
  const tripwire = `import net from 'node:net';
    import childProcess from 'node:child_process';
    net.Server.prototype.listen = () => { throw new Error('Unexpected TCP bind'); };
    childProcess.execFile = () => { throw new Error('Unexpected daemon command'); };`;
  const result = childProcess.spawnSync(process.execPath, [
    '--import', 'data:text/javascript,' + encodeURIComponent(tripwire), 'server.mjs', '--start-private-tailnet',
  ], { cwd: new URL('../', import.meta.url), encoding: 'utf8', timeout: 5000, windowsHide: true });
  assert.ifError(result.error);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /startup blocked before bind.*WFP TCP arrival-interface/u);
  assert.doesNotMatch(result.stderr, /Unexpected/u);
});
