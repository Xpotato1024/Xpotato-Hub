import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { parseDeviceProfiles, readDeviceProfiles } from '../apps/local-hub/device-profiles.mjs';
import { projectRunnerSnapshot } from '../apps/local-hub/runner-management.mjs';
import { createServer } from '../apps/local-hub/server.mjs';
import { inventoryProfile } from '../scripts/export-device-profile.mjs';

const fixturePath = new URL('./fixtures/device-profiles.json', import.meta.url);
const fixture = JSON.parse(await readFile(fixturePath, 'utf8'));
const measuredAt = fixture.devices[0].measurement.measuredAt;
const api = '/api/local/runner-management';

test('local export includes observed inventory only and emits a valid optional profile', () => {
  const inventory = { os: 'Fixture OS 1', models: ['Fixture CPU', 'Fixture CPU'], memoryCapacityBytes: 4321 };
  assert.deepEqual(inventoryProfile('fixture-laptop', 'laptop', inventory), {
    version: 1, devices: [{ id: 'fixture-laptop', kind: 'laptop', os: 'Fixture OS 1',
      cpuModel: 'Fixture CPU', memoryCapacityBytes: 4321 }],
  });
  assert.deepEqual(inventoryProfile('fixture-server', 'server', {
    ...inventory, models: ['Fixture CPU 1', 'Fixture CPU 2'], os: '/private/system', memoryCapacityBytes: 0,
  }).devices, [{ id: 'fixture-server', kind: 'server' }]);
  assert.throws(() => inventoryProfile('fixture-laptop', 'invalid', inventory));
});

test('export includes available logical core counts within the supported range', () => {
  for (const logicalCores of [1, 8, 65536]) {
    assert.deepEqual(inventoryProfile('fixture-laptop', 'laptop', {
      models: [], logicalCores, allocatedLogicalCores: 2,
    }).devices, [{ id: 'fixture-laptop', kind: 'laptop', logicalCores }]);
  }
});

test('export omits absent and unusable available logical core counts', () => {
  const inventory = { models: ['Fixture CPU', 'Fixture CPU'], allocatedLogicalCores: 2 };
  const expected = [{ id: 'fixture-laptop', kind: 'laptop', cpuModel: 'Fixture CPU' }];
  assert.deepEqual(inventoryProfile('fixture-laptop', 'laptop', inventory).devices, expected);
  for (const logicalCores of [undefined, null, 0, -1, 1.5, 65537, NaN, Infinity, '8']) {
    assert.deepEqual(inventoryProfile('fixture-laptop', 'laptop', { ...inventory, logicalCores }).devices,
      expected);
  }
});

test('exported hostname preserves case and joins the desktop by its registered Runner ID', () => {
  const document = inventoryProfile('ws-01', 'desktop', {
    host: 'WS-01', models: [], logicalCores: 8, credential: 'fixture-secret',
  });
  assert.deepEqual(document, {
    version: 1, devices: [{ id: 'ws-01', kind: 'desktop', label: 'WS-01', logicalCores: 8 }],
  });
  const db = createLedger(':memory:');
  try {
    db.prepare("INSERT INTO runners VALUES (?, 'active')").run('ws-01');
    const profiles = parseDeviceProfiles(JSON.stringify(document));
    const { endpoints } = projectRunnerSnapshot(db, undefined, profiles);
    assert.deepEqual(endpoints.map(({ name }) => name), ['fixture-desktop', 'fixture-unknown', 'ws-01']);
    assert.equal(endpoints[2].registration, 'active');
    assert.equal(endpoints[2].profile.label, 'WS-01');
    assert.equal(endpoints[2].profile.logicalCores, 8);
  } finally {
    db.close();
  }
});

test('export omits missing, unknown and invalid hostnames without changing the ID', () => {
  for (const host of [undefined, '', 'UnKnOwN', 'WS 01', 'WS..01', '/private/host', 'user@example.test']) {
    assert.deepEqual(inventoryProfile('ws-01', 'desktop', { host, models: [] }).devices,
      [{ id: 'ws-01', kind: 'desktop' }]);
  }
});

test('device settings preserve zero, unknown, absent GPU and dated measurements', () => {
  const profiles = parseDeviceProfiles(JSON.stringify(fixture), measuredAt);
  const desktop = profiles.get('fixture-desktop');
  assert.equal(desktop.measurement.cpuPercent, 0);
  assert.deepEqual(desktop.measurement.gpuPercents, [0, 21]);
  assert.equal(desktop.measurement.workspaceUsedBytes > desktop.workspaceStorageLimitBytes, true);
  assert.deepEqual(profiles.get('fixture-laptop').gpus, []);
  assert.equal(profiles.get('fixture-cloud').gpus, undefined);
  const partial = structuredClone(fixture);
  partial.devices[0].measurement.gpuPercents = [null, 0];
  assert.deepEqual(parseDeviceProfiles(JSON.stringify(partial), measuredAt)
    .get('fixture-desktop').measurement.gpuPercents, [null, 0]);
});

test('device profile validation fails closed for unknown, unsafe or out-of-bounds fields', () => {
  const rejects = [
    doc => { doc.extra = true; },
    doc => { doc.version = 2; },
    doc => { doc.devices.push(doc.devices[0]); },
    doc => { doc.devices = Array.from({ length: 31 }, (_, i) => ({ id: `fixture-${i}`, kind: 'cloud' })); },
    (_, device) => { device.id = 'invalid name'; },
    (_, device) => { device.kind = 'toString'; },
    (_, device) => { device.label = 'a'.repeat(97); },
    (_, device) => { device.cpuModel = 'C:\\private\\device'; },
    (_, device) => { device.os = '<svg onload=test>'; },
    (_, device) => { device.logicalCores = 2; },
    (_, device) => { device.memoryQuotaBytes = device.memoryCapacityBytes + 1; },
    (_, device) => { device.workspaceStorageLimitBytes = -1; },
    (_, device) => { device.gpus = Array(9).fill({ name: 'Fixture GPU' }); },
    (_, device) => { device.gpus[0].credential = 'hidden-secret'; },
    (_, device) => { device.measurement.cpuPercent = 101; },
    (_, device) => { device.measurement.measuredAt = measuredAt + 1; },
    (_, device) => { device.measurement.gpuPercents = [0]; },
    (_, device) => { device.measurement.gpuPercents = [null, null]; },
    (_, device) => { device.measurement = { measuredAt }; },
  ];
  for (const mutate of rejects) {
    const copy = structuredClone(fixture);
    mutate(copy, copy.devices[0]);
    assert.throws(() => parseDeviceProfiles(JSON.stringify(copy), measuredAt), /Invalid device profiles/);
  }
});

function createLedger(path) {
  const db = new DatabaseSync(path);
  db.exec(`
    CREATE TABLE runners (runner TEXT PRIMARY KEY, state TEXT);
    CREATE TABLE tasks (work_id TEXT PRIMARY KEY, runner TEXT, started_at INTEGER, completed_at INTEGER, brief TEXT);
    INSERT INTO runners VALUES ('fixture-desktop', 'active'), ('fixture-unknown', 'active');
    INSERT INTO tasks VALUES ('fixture-started', 'fixture-desktop', ${measuredAt}, NULL, '');
  `);
  return db;
}

test('configured cards and ledger cards merge by stable ID under the existing display bound', () => {
  const db = createLedger(':memory:');
  try {
    const insert = db.prepare("INSERT INTO runners VALUES (?, 'active')");
    for (let index = 0; index < 30; index++) insert.run(`x-fixture-${index}`);
    const data = projectRunnerSnapshot(db, undefined, parseDeviceProfiles(JSON.stringify(fixture)));
    assert.equal(data.endpointsTruncated, true);
    assert.equal(data.endpoints.length, 30);
    assert.deepEqual(data.endpoints.slice(0, 5).map(({name, registration}) => [name, registration]), [
      ['fixture-cloud', null], ['fixture-desktop', 'active'], ['fixture-laptop', null],
      ['fixture-server', null], ['fixture-unknown', 'active'],
    ]);
    assert.equal(data.endpoints[1].work[0].state, 'started');
    assert.equal(data.endpoints[4].profile, undefined);
  } finally {
    db.close();
  }
});

test('local management HTTP projects safe fields and retains configured devices with an offline ledger', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'hub-device-profiles-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const profilePath = join(dir, 'devices.json');
  const ledgerPath = join(dir, 'fixture.sqlite');
  await writeFile(profilePath, JSON.stringify(fixture));
  createLedger(ledgerPath).close();
  const app = createServer(undefined, { runnerSnapshotPath: ledgerPath, deviceProfilesPath: profilePath });
  app.listen(0, '127.0.0.1');
  await once(app, 'listening');
  try {
    const get = (path = api, options) => fetch(`http://127.0.0.1:${app.address().port}${path}`, options);
    const browser = await get('/management');
    assert.equal(browser.status, 200);
    const initial = await (await get()).text();
    assert.doesNotMatch(initial, /fixture\.sqlite|devices\.json|simulatedActive|running/);
    const desktop = JSON.parse(initial).endpoints.find(device => device.name === 'fixture-desktop');
    assert.equal(desktop.profile.measurement.cpuPercent, 0);
    assert.deepEqual(desktop.work.map(({ state }) => state), ['started']);
    assert.equal((await get(api, { method: 'PUT', body: '{}' })).status, 405);
    assert.equal((await get(api, { headers: { origin: 'https://untrusted.invalid' } })).status, 403);
    assert.equal((await get(api + '?deviceProfiles=elsewhere')).status, 404);
    assert.equal((await get(api, { method: 'HEAD' })).headers.get('cache-control'), 'no-store');

    await writeFile(profilePath, JSON.stringify({ ...fixture, credential: 'hidden-path-or-secret' }));
    const invalid = await (await get()).text();
    assert.doesNotMatch(invalid, /hidden-path-or-secret|credential|devices\.json/);
    assert.equal(JSON.parse(invalid).profileStatus, 'unavailable');
    assert.deepEqual(JSON.parse(invalid).endpoints.map(({ name }) => name), ['fixture-desktop', 'fixture-unknown']);

    for (const bad of [Buffer.alloc(128 * 1024 + 1), Buffer.from([0xff]), 'invalid JSON']) {
      await writeFile(profilePath, bad);
      assert.equal(readDeviceProfiles(profilePath).profileStatus, 'unavailable');
    }
    await writeFile(profilePath, JSON.stringify(fixture));
    await rm(ledgerPath);
    const offline = await (await get()).json();
    assert.equal(offline.status, 'unavailable');
    assert.equal(offline.endpoints.length, 4);
    assert.ok(offline.endpoints.every(device => device.registration === null && device.work.length === 0));
    assert.equal(offline.endpoints[0].profile.kind, 'cloud');
    assert.equal(readDeviceProfiles('relative.json').profileStatus, 'unavailable');
    assert.equal(readDeviceProfiles(dir).profileStatus, 'unavailable');
  } finally {
    app.closeAllConnections();
    await new Promise(resolve => app.close(resolve));
  }
});
