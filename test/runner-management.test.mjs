import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Socket } from 'node:net';
import { performance } from 'node:perf_hooks';
import { DatabaseSync } from 'node:sqlite';
import { createServer } from '../apps/local-hub/server.mjs';
import { projectEndpointObservationCounts, projectRunnerSnapshot, readRunnerSnapshot, runnerProjects } from '../apps/local-hub/runner-management.mjs';
import { createRegisteredRunnerObservation } from '../apps/local-hub/domain/registered-runner-observation.mjs';
import { viewRejection } from '../apps/local-hub/tailnet-view.mjs';
import { REVIEW_PROFILE } from '../apps/local-runner/document-review.mjs';
import { GIT_PROFILE } from '../apps/local-runner/git-contract.mjs';
import { createObservationChannel } from '../apps/local-runner/observation-transport.mjs';
import { encodeResult, sumBrief } from '../apps/local-runner/protocol.mjs';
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
          { id: 'fixture-done', projectId: 'unclassified', state: 'completed', startedAt: start, completedAt: start + 1000,
            recordedElapsedMs: 1000 },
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

test('Runner snapshot marks only active registrations with a valid certificate deadline at or before the Hub clock', () => {
  const db = new DatabaseSync(':memory:');
  try {
    populate(db);
    db.exec('ALTER TABLE runners ADD COLUMN cert_until INTEGER;');
    const setExpiry = db.prepare('UPDATE runners SET cert_until = ? WHERE runner = ?');
    for (const [name, deadline] of [
      ['fixture-active', start],
      ['fixture-pending', start - 1],
      ['fixture-revoked', start - 1],
    ]) setExpiry.run(deadline, name);
    const addRunner = db.prepare("INSERT INTO runners VALUES (?, 'active', 'hidden', ?)");
    for (const [name, deadline] of [
      ['fixture-missing', null],
      ['fixture-invalid', 'invalid'],
      ['fixture-fractional', start - 0.5],
      ['fixture-negative', -1],
      ['fixture-overflow', 9223372036854775807n],
      ['fixture-future', start + 1],
    ]) addRunner.run(name, deadline);
    db.exec('PRAGMA query_only = ON;');

    const at = now => new Map(projectRunnerSnapshot(db, undefined, undefined, now).endpoints.map(row => [row.name, row]));
    const {aiWorkerObservation,...eligible} = at(start - 1).get('fixture-active');
    assert.equal(Object.hasOwn(eligible,'certificateExpired'),false);
    assert.equal(aiWorkerObservation,'unconnected');
    const endpoints = at(start);
    assert.deepEqual(endpoints.get('fixture-active'), { ...eligible, certificateExpired: true });
    assert.equal(endpoints.get('fixture-pending').registration, 'pending');
    assert.equal(endpoints.get('fixture-revoked').registration, 'revoked');
    assert.equal(endpoints.get('fixture-future').aiWorkerObservation,'unconnected');
    for (const [name,row] of endpoints) {
      if (name !== 'fixture-future') assert.equal(Object.hasOwn(row,'aiWorkerObservation'),false,name);
      assert.equal(Object.hasOwn(row,'activeObservedAIWorkers'),false,name);
    }
    for (const [name, row] of endpoints) {
      if (name !== 'fixture-active') assert.equal(Object.hasOwn(row, 'certificateExpired'), false, name);
    }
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

test('localhost Runner API projects only completed arithmetic answers that match the stored brief', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'hub-runner-snapshot-'));
  const path = join(dir, 'answers.sqlite');
  const brief = sumBrief('40, 3');
  const matching = encodeResult({ status: 'completed', answer: 43 }, brief);
  const fixtures = [
    ['matching', brief, matching, 43],
    ['zero', sumBrief('7, -7'), '{"status":"completed","answer":0}', 0],
    ['negative', sumBrief('-7, 2'), '{"status":"completed","answer":-5}', -5],
    ['wrong-answer', brief, '{"status":"completed","answer":42}'],
    ['string-answer', brief, '{"status":"completed","answer":"43"}'],
    ['fractional-answer', brief, '{"status":"completed","answer":43.5}'],
    ['invalid-json', brief, 'hidden-malformed-result'],
    ['missing-answer', brief, '{"status":"completed"}'],
    ['extra-field', brief, '{"status":"completed","answer":43,"token":"hidden-token"}'],
    ['failed', brief, '{"status":"worker-failed"}'],
    ['missing-result', brief, null],
    ['blob-result', brief, Buffer.from(matching)],
    ['review', REVIEW_PROFILE, matching],
    ['git', GIT_PROFILE, matching],
    ['unknown', 'hidden-brief', matching],
    ['unfinished', brief, matching, undefined, null],
    ['invalid-completion', brief, matching, undefined, 'invalid'],
  ];
  try {
    const db = new DatabaseSync(path);
    try {
      populate(db);
      const addRunner = db.prepare("INSERT INTO runners VALUES (?, 'active', 'hidden-fingerprint')");
      const addWork = db.prepare("INSERT INTO tasks VALUES (?, ?, ?, ?, ?, ?, 'hidden-attempt', 'hidden-receipt')");
      for (const [id, taskBrief, result, , completedAt = start + 1000] of fixtures) {
        addRunner.run(`result-${id}`);
        addWork.run(id, `result-${id}`, start, completedAt, taskBrief, result);
      }
    } finally {
      db.close();
    }
    const response = await localHandler({ runnerSnapshotPath: path })(api);
    assert.equal(response.status, 200);
    const body = await response.text();
    const work = new Map(JSON.parse(body).endpoints.flatMap(endpoint => endpoint.work.map(row => [row.id, row])));
    for (const [id, , , answer] of fixtures) {
      const row = work.get(id);
      assert.ok(row, id);
      assert.equal(Object.hasOwn(row, 'recordedAnswer'), answer !== undefined, id);
      if (answer !== undefined) assert.equal(row.recordedAnswer, answer, id);
    }
    assert.doesNotMatch(body, /"(?:brief|storedResult|result|answer|fingerprint|attemptId|claimReceipt|token)"\s*:|hidden-|隔離試験用/);

    const legacy = new DatabaseSync(path);
    try {
      legacy.exec('ALTER TABLE tasks DROP COLUMN result;');
    } finally {
      legacy.close();
    }
    const legacyResponse = await localHandler({ runnerSnapshotPath: path })(api);
    assert.equal(legacyResponse.status, 200);
    const { endpoints } = await legacyResponse.json();
    const [legacyWork] = endpoints.find(({ name }) => name === 'result-matching').work;
    assert.deepEqual(legacyWork, {
      id: 'matching', projectId: 'synthetic-qa', state: 'completed',
      startedAt: start, completedAt: start + 1000, recordedElapsedMs: 1000,
    });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('localhost Runner API includes the interval only for completed work with valid, ordered timestamps', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'hub-runner-snapshot-'));
  const path = join(dir, 'elapsed.sqlite');
  try {
    const db = new DatabaseSync(path);
    try {
      populate(db);
      const addWork = db.prepare(`
        INSERT INTO tasks (work_id, runner, started_at, completed_at)
        VALUES (?, 'fixture-pending', ?, ?)
      `);
      for (const [id, startedAt, completedAt] of [
        ['fixture-missing-start', null, start],
        ['fixture-invalid-start', -1, start],
        ['fixture-invalid-completion', start, 'invalid'],
        ['fixture-reversed', start + 1, start],
        ['fixture-zero', 0, 0],
      ]) addWork.run(id, startedAt, completedAt);
      db.exec(`
        ALTER TABLE tasks ADD COLUMN reconciliation TEXT;
        ALTER TABLE tasks ADD COLUMN expired_at_ms INTEGER;
        INSERT INTO tasks (work_id, runner, started_at, reconciliation, expired_at_ms) VALUES
          ('fixture-reconciled', 'fixture-revoked', ${start}, 'checked', NULL),
          ('fixture-expired', 'fixture-revoked', NULL, NULL, ${start});
      `);
    } finally {
      db.close();
    }
    const response = await localHandler({ runnerSnapshotPath: path })(api);
    assert.equal(response.status, 200);
    const { endpoints } = await response.json();
    const work = new Map(endpoints.flatMap(({ work }) => work.map(row => [row.id, row])));
    assert.equal(work.get('fixture-done').recordedElapsedMs, 1000);
    assert.equal(work.get('fixture-zero').recordedElapsedMs, 0);
    for (const id of [
      'fixture-open', 'fixture-queued', 'fixture-reconciled', 'fixture-expired',
      'fixture-missing-start', 'fixture-invalid-start', 'fixture-invalid-completion', 'fixture-reversed',
    ]) assert.equal(Object.hasOwn(work.get(id), 'recordedElapsedMs'), false, id);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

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
  const managementModule = await request('/management.mjs');
  assert.match(managementModule.headers.get('content-type'), /javascript/);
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

test('read-only task snapshots omit the local management header', async () => {
  const readOnlyData = { revision: 2, tasks: [{ id: 'fixture-task' }] };
  const reviewRepo = 'fixture/hub';
  const request = localHandler({ readOnlyData, reviewRepo, reviewHandler() {} });
  const tasks = await request('/api/tasks');
  assert.equal(tasks.status, 200);
  assert.equal(tasks.headers.get('X-Hub-Local-Management'), null);
  assert.equal(tasks.headers.get('X-Hub-Local-Review-Repo'), reviewRepo);
  assert.deepEqual(await tasks.json(), readOnlyData);

  const write = await request('/api/tasks', { method: 'PUT' });
  assert.equal(write.status, 404);
});

test('snapshot rejects a missing or non-SQLite file without disclosing the path', async () => {
  assert.deepEqual(await readRunnerSnapshot('relative.sqlite'), { status: 'unavailable' });
  assert.deepEqual(await readRunnerSnapshot(join(tmpdir(), 'absent-' + crypto.randomUUID() + '.sqlite')), { status: 'unavailable' });
  const response = await localHandler({ runnerSnapshotPath: import.meta.filename })(api);
  assert.deepEqual(await response.json(), { status: 'unavailable' });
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
      const [endpoint] = JSON.parse(body).endpoints;
      assert.equal(endpoint.registration, 'active');
      assert.equal(endpoint.certificateExpired, true);
      assert.equal(endpoint.work[0].id, 'fixture-open');
      assert.equal(endpoint.work[0].projectId, 'synthetic-qa');
      assert.doesNotMatch(body, /hidden-|fingerprint|attempt|receipt|sqlite|cert_until|certUntil/);
      assert.equal(body.includes(String(start + 10000)), false);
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

test('endpoint observation counts follow verified exact names and preserve unknown', async () => {
  const endpoints=[
    {name:'runner-a', registration:'active'},{name:'runner-b',registration:'active'},
    {name:'runner-c',registration:'active'},{name:'runner-revoked',registration:'revoked'},
    {name:'runner-expired',registration:'active',certificateExpired:true},
  ];
  const existing={status:'snapshot',endpoints};
  const observation = activeObservedGitJobs => ({ activeObservedGitJobs, lastGitObservationAtMs: start });
  const confirmed=await projectEndpointObservationCounts(existing,async names=>{
    assert.deepEqual(names,['runner-a','runner-b','runner-c']);
    return new Map([['runner-a',observation(1)],['runner-b',observation(2)],
      ['runner-c',{ ...observation(3), lastGitObservationAtMs: 'invalid' }],
      ['runner-revoked',observation(7)],['runner-expired',observation(7)],['external-runner',observation(5)]]);
  });
  assert.deepEqual(confirmed.endpoints.map(row=>[row.name,row.activeObservedGitJobs,row.lastGitObservationAtMs]),[
    ['runner-a',1,start],['runner-b',2,start],['runner-c',null,null],
    ['runner-revoked',null,null],['runner-expired',null,null],
  ]);
  const offline=await projectEndpointObservationCounts(existing,async()=>{throw Error('private fixture');});
  assert.ok(offline.endpoints.every(row=>row.activeObservedGitJobs===null && row.lastGitObservationAtMs===null));
});

function endpointObservationFixture(t) {
  let monotonic = 0;
  let hubTime = start;
  t.mock.method(performance, 'now', () => monotonic);
  const runnerId = 'fixture-runner';
  const binding = { taskId: 'fixture-task', attemptId: 'fixture-attempt', runId: 'fixture-run', fence: 1 };
  const identity = {};
  const controller = {
    withRunningObservation(peer, slot, accept) {
      assert.deepEqual(peer, identity);
      assert.deepEqual(slot, binding);
      return accept({ workId: 'fixture-work', expiresAtMs: start + 60000, runnerId });
    },
  };
  const registered = createRegisteredRunnerObservation(controller, { staleAfterMs: 500, challengeTtlMs: 250 }, () => hubTime);
  const observe = createObservationChannel(registered.withReceiver);
  const snapshot = { endpoints: [{ name: runnerId }, { name: 'unobserved-runner' }] };
  return {
    socket() {
      const socket = new Socket(); // A real socket lifecycle without binding or connecting.
      t.after(() => socket.destroy());
      return socket;
    },
    challenge: socket => observe(identity, socket, { action: 'challenge', ...binding }),
    receive: (socket, grant, kind, seq) => observe(identity, socket, { action: 'receipt', ...binding, ...grant, kind, seq }),
    async read() {
      const result = await projectEndpointObservationCounts(snapshot, registered.readEndpointObservationCounts);
      return result.endpoints.map(row => [row.activeObservedGitJobs, row.lastGitObservationAtMs]);
    },
    advance(ms) { monotonic += ms; hubTime += ms; },
  };
}

test('management counts current Git observation and retains its Hub time at the freshness boundary', async t => {
  const fixture = endpointObservationFixture(t);
  const socket = fixture.socket();
  const grant = fixture.challenge(socket);
  assert.deepEqual(await fixture.read(), [[null, null], [null, null]]);
  assert.deepEqual(fixture.receive(socket, grant, 'spawned', 1), { accepted: true });
  fixture.advance(499);
  assert.deepEqual(await fixture.read(), [[1, start], [null, null]]);
  fixture.advance(1);
  assert.deepEqual(await fixture.read(), [[0, start], [null, null]]);
});

test('management stops counting on disconnect or generation replacement before receipt age changes', async t => {
  const fixture = endpointObservationFixture(t);
  const first = fixture.socket();
  const initial = fixture.challenge(first);
  assert.deepEqual(fixture.receive(first, initial, 'spawned', 1), { accepted: true });
  assert.deepEqual(await fixture.read(), [[1, start], [null, null]]);
  first.destroy();
  assert.deepEqual(await fixture.read(), [[0, start], [null, null]]);

  fixture.advance(10);
  const second = fixture.socket();
  const resumed = fixture.challenge(second);
  assert.deepEqual(await fixture.read(), [[0, start], [null, null]]);
  assert.deepEqual(fixture.receive(second, resumed, 'heartbeat', 2), { accepted: true });
  assert.deepEqual(await fixture.read(), [[1, start + 10], [null, null]]);

  fixture.advance(10);
  const third = fixture.socket();
  const replacement = fixture.challenge(third);
  assert.equal(second.destroyed, false);
  assert.deepEqual(await fixture.read(), [[0, start + 10], [null, null]]);
  assert.deepEqual(fixture.receive(third, replacement, 'heartbeat', 3), { accepted: true });
  second.destroy();
  assert.deepEqual(await fixture.read(), [[1, start + 20], [null, null]]);
});
