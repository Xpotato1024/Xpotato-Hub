import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import test from 'node:test';
import { createServer, loadLocalReviewOptions } from '../apps/local-hub/server.mjs';
import { createView } from '../apps/local-hub/tailnet-view.mjs';

const header = 'X-Hub-Provider-Startup';
const missing = 'owner-binding=unverified; provider-grants=unverified; observations=unavailable';

async function request(server, overrides) {
  const headers = {};
  let status;
  let body;
  await server.listeners('request')[0]({
    method: 'HEAD', url: '/management', headers: { host: '127.0.0.1:4317' },
    socket: { localPort: 4317, remoteAddress: '127.0.0.1' }, ...overrides,
  }, {
    setHeader(name, value) { headers[name] = value; },
    writeHead(code, values) { status = code; Object.assign(headers, values); },
    end(content) { body = content; },
  });
  return { status, headers, body };
}

test('normal Hub exposes the same redacted startup check on local HEAD and GET', async t => {
  const env = process.env;
  process.env = {};
  t.after(() => { process.env = env; });
  const server = createServer(undefined, await loadLocalReviewOptions());
  for (const method of ['HEAD', 'GET']) {
    const result = await request(server, { method });
    assert.equal(result.status, 200);
    assert.equal(result.headers[header], `v1; runner-review=not-configured; ${missing}`);
    assert.equal(result.headers['Cache-Control'], 'no-store');
    if (method === 'HEAD') assert.equal(result.body, '');
    else assert.doesNotMatch(result.body, /導入済み/);
  }
  for (const [overrides, status] of [
    [{ headers: { host: '127.0.0.1:4317', origin: 'https://fixture.invalid' } }, 403],
    [{ socket: { localPort: 4317, remoteAddress: '100.64.0.5' } }, 403],
    [{ method: 'POST' }, 405],
    [{ url: '/management?runner=fixture' }, 404],
    [{ url: '/management.mjs' }, 200],
  ]) {
    const result = await request(server, overrides);
    assert.equal(result.status, status);
    assert.equal(result.headers[header], undefined);
  }
  const view = createView({ listenIP: '100.64.0.4', listenPort: 4318, backendPort: 4317 });
  const tailnet = await request(view, {
    headers: { host: '100.64.0.4:4318' }, rawHeaders: ['Host', '100.64.0.4:4318'],
    socket: { localAddress: '100.64.0.4', remoteAddress: '100.64.0.5' },
  });
  assert.equal(tailnet.status, 404);
  assert.equal(tailnet.headers[header], undefined);
  assert.equal((await request(createServer())).headers[header], undefined);
});

test('validated review settings are reported separately from provider verification', async t => {
  const env = process.env;
  process.env = {
    HUB_LOCAL_REVIEW_REPOSITORY: 'fixture-owner/fixture-repo',
    HUB_REVIEW_INTAKE_DB: resolve('fixture-intake.sqlite'),
    HUB_REVIEW_INTAKE_OPERATOR_KEY: 'a'.repeat(64),
    HUB_REVIEW_INTAKE_TASK_ID: 'fixture-task',
    HUB_REVIEW_CORRECTION_CHECKOUT: resolve('fixture-checkout'),
    HUB_REVIEW_CORRECTION_GIT: process.execPath,
    HUB_REVIEW_CORRECTION_FILE: 'fixture.txt',
    HUB_REVIEW_CORRECTION_EXPECTED_SHA256: 'b'.repeat(64),
    HUB_GITHUB_LIVE_REVIEW_ENABLED: '1',
    HUB_GITHUB_CANARY_ENABLED: '1',
    HUB_GITHUB_INSTALLATION_ID: '10',
    HUB_GITHUB_OWNER_ID: '11',
    HUB_GITHUB_REPOSITORY_ID: '12',
    HUB_GITHUB_TOKEN_INSTALLATION_ID: '10',
    HUB_GITHUB_INSTALLATION_TOKEN: 'ghs_fixture',
    HUB_GITHUB_TOKEN_EXPIRES_AT: new Date(Date.now() + 60_000).toISOString(),
    HUB_REVIEW_REGISTERED_QUEUE_DB: resolve('fixture-queue.sqlite'),
    HUB_REVIEW_REGISTERED_RUNNER: 'fixture-runner',
    HUB_REVIEW_REGISTERED_FINGERPRINT: Array(32).fill('1A').join(':'),
    HUB_REVIEW_REGISTERED_REPO_ID: 'fixture-repo',
    HUB_REVIEW_REGISTERED_EXPECTED_BYTES: '10',
  };
  t.after(() => { process.env = env; });
  for (const requireRegistered of [false, true]) {
    const options = await loadLocalReviewOptions({ requireRegistered });
    const result = await request(createServer(undefined, options));
    assert.equal(result.status, 200);
    assert.equal(result.headers[header], `v1; runner-review=settings-validated; ${missing}`);
  }
  delete process.env.HUB_REVIEW_REGISTERED_RUNNER;
  await assert.rejects(loadLocalReviewOptions({ requireRegistered: true }), /登録 Runner/);
});
