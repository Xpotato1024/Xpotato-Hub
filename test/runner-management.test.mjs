import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createServer } from '../apps/local-hub/server.mjs';
import { projectRunnerSnapshot, readRunnerSnapshot, runnerProjects } from '../apps/local-hub/runner-management.mjs';
import { viewRejection } from '../apps/local-hub/tailnet-view.mjs';
import { sumBrief } from '../apps/local-runner/protocol.mjs';
import { openHub } from '../apps/local-runner/storage.mjs';

const api = '/api/local/runner-management';
const paths = ['/management', '/management.mjs', api, api + '?project=synthetic-qa'];
const start = 1700000000000;

function populate(db) {
  db.exec(`
    CREATE TABLE runners (runner TEXT PRIMARY KEY, state TEXT, fingerprint TEXT);
    CREATE TABLE tasks (work_id TEXT PRIMARY KEY, runner TEXT, started_at INTEGER,
      completed_at INTEGER, brief TEXT, result TEXT, attempt_id TEXT, claim_receipt TEXT);
    INSERT INTO runners VALUES
      ('fixture-active', 'active', 'hidden-fingerprint'),
      ('fixture-pending', 'pending', 'hidden-pending'),
      ('fixture-revoked', 'revoked', 'hidden-revoked');
    INSERT INTO tasks VALUES
      ('fixture-open', 'fixture-active', ${start + 100}, NULL, 'hidden-brief', NULL, 'hidden-attempt', 'hidden-receipt'),
      ('fixture-done', 'fixture-active', ${start}, ${start + 1000}, 'hidden-brief', 'hidden-result', 'hidden-attempt', NULL),
      ('fixture-queued', 'fixture-revoked', NULL, NULL, 'hidden-brief', NULL, 'hidden-attempt', NULL);
  `);
}

test('Runner snapshot projects registration and recorded work only, including absent records', () => {
  const db = new DatabaseSync(':memory:');
  try {
    populate(db);
    db.exec('PRAGMA query_only = ON;');
    assert.deepEqual(projectRunnerSnapshot(db), {
      status: 'snapshot', projects: runnerProjects, endpointsTruncated: false, endpoints: [
        { name: 'fixture-active', registration: 'active', lastActivityAt: start + 1000, workTruncated: false, work: [
          { id: 'fixture-open', projectId: 'unclassified', state: 'started', startedAt: start + 100, completedAt: null },
          { id: 'fixture-done', projectId: 'unclassified', state: 'completed', startedAt: start, completedAt: start + 1000 },
        ] },
        { name: 'fixture-pending', registration: 'pending', lastActivityAt: null, workTruncated: false, work: [] },
        { name: 'fixture-revoked', registration: 'revoked', lastActivityAt: null, workTruncated: false, work: [
          { id: 'fixture-queued', projectId: 'unclassified', state: 'assigned', startedAt: null, completedAt: null },
        ] },
      ],
    });
  } finally {
    db.close();
  }
});

test('Runner snapshot bounds endpoints and work history, retaining unfinished assignment', () => {
  const db = new DatabaseSync(':memory:');
  try {
    populate(db);
    const addRunner = db.prepare("INSERT INTO runners VALUES (?, 'active', 'hidden')");
    const addWork = db.prepare("INSERT INTO tasks (work_id, runner, completed_at) VALUES (?, 'fixture-active', ?)");
    for (let i = 0; i < 31; i++) addRunner.run(`overflow-${i}`);
    for (let i = 0; i < 10; i++) addWork.run(`history-${i}`, start + 2000 + i);
    const data = projectRunnerSnapshot(db);
    assert.equal(data.endpoints.length, 30);
    assert.equal(data.endpointsTruncated, true);
    const { work, workTruncated, lastActivityAt } = data.endpoints[0];
    assert.equal(workTruncated, true);
    assert.equal(lastActivityAt, start + 2009);
    assert.deepEqual(work.map(w => w.id), ['fixture-open', 'history-9', 'history-8', 'history-7', 'history-6', 'history-5']);
    db.prepare('UPDATE tasks SET brief = ? WHERE work_id = ?').run(sumBrief('1, 2'), 'fixture-done');
    const filtered = projectRunnerSnapshot(db, ['synthetic-qa']).endpoints[0];
    assert.equal(filtered.workTruncated, false);
    assert.equal(filtered.lastActivityAt, lastActivityAt);
    assert.deepEqual(filtered.work.map(w => w.id), ['fixture-done']);
    assert.deepEqual(projectRunnerSnapshot(db, []).endpoints[0].work, []);
  } finally {
    db.close();
  }
});

test('management stays outside the Tailnet allowlist', () => {
  const config = { listenIP: '100.64.0.1', listenPort: 4319, backendPort: 4317 };
  const headers = { host: '100.64.0.1:4319' };
  for (const url of paths) {
    const req = { url, method: 'GET', headers, rawHeaders: Object.entries(headers).flat(),
      socket: { localAddress: config.listenIP, remoteAddress: '100.64.0.2' } };
    assert.equal(viewRejection(req, config)?.[0], 404);
  }
});

async function localEntry(options, run) {
  const server = createServer(undefined, options);
  try {
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const origin = `http://127.0.0.1:${server.address().port}`;
    await run((path, options) => fetch(origin + path, options));
  } finally {
    if (server.listening) await new Promise(resolve => server.close(resolve));
  }
}

function localHandler(options) {
  const [handle] = createServer(undefined, options).listeners('request');
  return (url, { method = 'GET', headers = {}, remoteAddress = '127.0.0.1' } = {}) => new Promise((resolve, reject) => {
    const request = { url, method, headers: { host: 'localhost:4317', ...headers }, socket: { localPort: 4317, remoteAddress } };
    let code;
    const responseHeaders = new Headers();
    const response = {
      setHeader: (name, value) => responseHeaders.set(name, value),
      writeHead: (status, headers) => {
        code = status;
        for (const [name, value] of Object.entries(headers)) responseHeaders.set(name, value);
      },
      end: body => resolve(new Response(body, { status: code, headers: responseHeaders })),
    };
    handle(request, response).catch(reject);
  });
}

test('localhost management serves the real UI and a truthful unconfigured API', async () => {
  const request = localHandler();
  const management = await (await request('/management')).text();
  const overview = await (await request('/project/')).text();
  const work = await (await request('/project/work.html?view=attention')).text();
  const row = page => page.match(/<div class="hub-header-row">[\s\S]+?<\/div>/)[0]
    .replace(/(id="hub-logo"[^>]+href=")[^"]+/, '$1').replace(/ aria-label="Xpotato Hub 概要"/, '');
  const drawer = page => page.match(/<dialog id="settings-drawer"[\s\S]+?<\/dialog>/)[0];
  assert.equal(row(management), row(overview));
  assert.equal(row(work), row(overview));
  assert.equal(drawer(management), drawer(overview));
  assert.equal(drawer(work), drawer(overview));
  const capability = await request('/management', { method: 'HEAD', headers: { 'sec-fetch-site': 'same-origin' } });
  assert.equal(capability.status, 200);
  assert.equal(capability.headers.get('X-Hub-Local-Management'), 'available');
  assert.equal(await capability.text(), '');
  for (const [path, expected] of [['/management/', 404], ['/management?project=*', 404], ['/management.mjs', 200]]) {
    const response = await request(path, { method: 'HEAD' });
    assert.equal(response.status, expected);
    assert.equal(response.headers.get('X-Hub-Local-Management'), null);
  }
  for (const path of ['/project/ui/hub-header.css', '/project/ui/project-filter.mjs',
    '/project/application/project-selection.mjs']) assert.equal((await request(path)).status, 200);
  assert.match((await request('/management.mjs')).headers.get('content-type'), /javascript/);
  assert.deepEqual(await (await request(api)).json(), { status: 'not-configured' });
  assert.equal(await (await request(api, { method: 'HEAD' })).text(), '');
  for (const method of ['POST', 'PUT', 'DELETE']) assert.equal((await request(api, { method })).status, 405);
  assert.equal((await request(api + '?file=elsewhere')).status, 404);
  for (const query of ['?project=unrecognized', '?project=synthetic-qa&project=', '?project=synthetic-qa,', '?project=synthetic-qa,synthetic-qa']) {
    assert.equal((await request(api + query)).status, 404);
  }
  assert.deepEqual(await (await request(api + '?project=')).json(), { status: 'not-configured' });
  assert.equal((await request(api, { headers: { origin: 'https://untrusted.invalid' } })).status, 403);
  assert.equal((await request(api, { headers: { host: 'untrusted.invalid:4317' } })).status, 403);
  assert.equal((await request(api, { remoteAddress: '100.64.0.2' })).status, 403);
  for (const method of ['GET', 'HEAD']) {
    const response = await request('/management', { method, headers: { 'sec-fetch-site': 'cross-site' } });
    assert.equal(response.status, 403);
    assert.equal(response.headers.get('X-Hub-Local-Management'), null);
  }
});

test('snapshot rejects a missing or non-SQLite file without disclosing the path', async () => {
  assert.deepEqual(await readRunnerSnapshot('relative.sqlite'), { status: 'unavailable' });
  assert.deepEqual(await readRunnerSnapshot(join(tmpdir(), 'absent-' + crypto.randomUUID() + '.sqlite')), { status: 'unavailable' });
  const response = await localHandler({ runnerSnapshotPath: import.meta.filename })(api);
  assert.deepEqual(await response.json(), { status: 'unavailable' });
});

const providerTarget = { runnerId: 'fixture-active', endpointId: 'fixture-endpoint', profileId: 'fixture-profile' };
const providerSection = html => html.match(/<section id="management-providers"[\s\S]+?<\/section>/)?.[0];

test('management keeps provider status unknown without a trusted observation', async () => {
  for (const options of [{}, { providerStateTargets: [providerTarget] }, {
    providerStateTargets: [providerTarget],
    readProviderObservation() { throw new Error('private reader failure'); },
  }]) {
    const response = await localHandler(options)('/management');
    assert.equal(response.status, 200);
    const section = providerSection(await response.text());
    assert.equal(section.match(/<td>未確認<\/td>/g).length, 6);
    assert.doesNotMatch(section, /private reader failure/);
  }
});

test('management binds trusted provider observations to each exact configured target', async () => {
  const other = { ...providerTarget, profileId: 'other-profile' };
  const fields = {
    installation: 'installed', account: 'account-verified',
    executionIdentity: 'private-sid', deviceCode: 'private-code', rawOutput: 'private-output',
  };
  const calls = [];
  let observationCurrent = true;
  const request = localHandler({
    providerStateTargets: [providerTarget, other, { ...other, endpointId: '<invalid>' }],
    readProviderObservation(scope) {
      calls.push(scope);
      if (!observationCurrent) return null;
      if (scope.provider === 'codex') return { ...scope, ...fields, ...providerTarget };
      if (scope.provider === 'google-antigravity') return { ...scope, ...fields, provider: 'codex' };
      if (scope.profileId === providerTarget.profileId) return { ...scope, installation: 'missing', account: 'unknown' };
      return null;
    },
  });
  const response = await request('/management');
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('cache-control'), 'no-store');
  assert.deepEqual(calls, [providerTarget, other].flatMap(target =>
    ['codex', 'google-antigravity', 'anthropic'].map(provider => ({ ...target, provider }))));
  const html = await response.text();
  assert.doesNotMatch(html, /private-sid|private-code|private-output|<invalid>/);
  const [matching, mismatching] = providerSection(html).split('<h3>').slice(1);
  assert.match(matching, /fixture-profile/);
  assert.match(matching, /Codex<\/th><td>導入済み<\/td><td>不要<\/td>/);
  assert.match(matching, /Google Antigravity CLI<\/th><td>未確認<\/td><td>未確認<\/td>/);
  assert.match(matching, /Claude Code<\/th><td>利用可能な CLI なし<\/td><td>未確認<\/td>/);
  assert.match(mismatching, /other-profile/);
  assert.equal(mismatching.match(/<td>未確認<\/td>/g).length, 6);
  observationCurrent = false;
  const refreshed = providerSection(await (await request('/management')).text());
  assert.equal(refreshed.match(/<td>未確認<\/td>/g).length, 12);
});

test('provider reader is unreachable outside the authorized management GET', async () => {
  let calls = 0;
  const options = {
    providerStateTargets: [providerTarget],
    readProviderObservation(scope) {
      calls++;
      return { ...scope, installation: 'installed', account: 'account-verified' };
    },
  };
  const request = localHandler(options);
  const readOnlyRequest = localHandler({ ...options, readOnlyData: { tasks: [] } });
  for (const [response, expected] of [
    [await request('/management', { remoteAddress: '100.64.0.2' }), 403],
    [await request('/management', { headers: { origin: 'https://untrusted.invalid' } }), 403],
    [await request('/management', { method: 'HEAD' }), 200],
    [await request('/management', { method: 'POST' }), 405],
    [await request('/management?profile=other-profile'), 404],
    [await request('/management.mjs'), 200],
    [await request(api), 200],
    [await request('/project/ui/provider-onboarding-status.mjs'), 404],
    [await readOnlyRequest('/management'), 404],
    [await readOnlyRequest('/api/tasks'), 200],
  ]) {
    assert.equal(response.status, expected);
    assert.doesNotMatch(await response.text(), /management-providers|fixture-profile|導入済み/);
  }
  assert.equal(calls, 0);
});

test('disk snapshot serves projected data without modifying the database or creating sidecars', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'hub-runner-snapshot-'));
  const path = join(dir, 'pilot #1.sqlite');
  try {
    const hub = openHub(path, () => start);
    try {
      const runner = 'fixture-active';
      const identity = { fingerprint: 'hidden-fingerprint', validFrom: start - 1, validTo: start + 10000 };
      hub.join(identity, hub.invite(runner).token);
      hub.approve(runner, identity.fingerprint);
      hub.dispatch(runner, 'fixture-open', sumBrief('1, 2'));
      const { workId, attemptId } = hub.claim(identity);
      hub.start(identity, workId, attemptId);
    } finally {
      hub.close();
    }
    const before = await readFile(path);
    await localEntry({ runnerSnapshotPath: path }, async request => {
      const response = await request(api);
      const body = await response.text();
      assert.equal(response.status, 200);
      assert.equal(JSON.parse(body).endpoints[0].work[0].id, 'fixture-open');
      assert.equal(JSON.parse(body).endpoints[0].work[0].projectId, 'synthetic-qa');
      assert.doesNotMatch(body, /hidden-|fingerprint|attempt|receipt|sqlite/);
      for (const scope of ['', 'development-support,document-review']) {
        const filtered = await (await request(api + '?project=' + scope)).json();
        assert.equal(filtered.endpoints[0].name, 'fixture-active');
        assert.deepEqual(filtered.endpoints[0].work, []);
      }
      assert.equal((await request(api, { method: 'PUT', body: '{}' })).status, 405);
    });
    assert.deepEqual(await readFile(path), before);
    assert.deepEqual(await readdir(dir), ['pilot #1.sqlite']);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
