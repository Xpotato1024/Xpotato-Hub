import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { initializeCiRepairRecorder } from '../../apps/local-hub/ci-repair-candidates.mjs';
import { exportBackup } from '../../packages/hub-backup/index.mjs';

const exe = process.platform === 'win32' && process.env.HUB_SEA_TEST_EXE;
const data = process.env.HUB_SEA_TEST_DATA;
const mcpData = process.env.HUB_SEA_TEST_MCP_DATA;

function runExe(work, env, args, input) {
  const isolatedEnv = Object.fromEntries(Object.entries(env).filter(([key]) => key.toLowerCase() !== 'path'));
  isolatedEnv.PATH = '';
  const result = spawnSync(resolve(exe), args, {
    cwd: work, env: isolatedEnv, input, encoding: 'utf8', timeout: 10_000, windowsHide: true,
  });
  assert.ifError(result.error);
  assert.equal(result.signal, null);
  return result;
}

function assertSeaStderr(stderr) {
  if (stderr === '') return;
  assert.match(stderr, /^\(node:\d+\) ExperimentalWarning: Single executable application is an experimental feature and might change at any time\r?\n\(Use `(?:node|xpotato-hub(?:\.exe)?) --trace-warnings \.\.\.` to show where the warning was created\)\r?\n(?![\s\S])/);
}

function withTemp(run) {
  const work = mkdtempSync(join(tmpdir(), 'hub-sea-test-'));
  const env = { ...process.env, TMP: work, TEMP: work };
  return Promise.resolve().then(() => run(work, env)).finally(() => {
    rmSync(work, { recursive: true, force: true });
  });
}

test('SEA executable requires an explicit existing data file and redacts errors', { skip: !exe }, () => withTemp((work, env) => {
  const run = args => runExe(work, env, args);
  const help = run(['--help']);
  assert.equal(help.status, 0);
  assert.equal(help.stdout, [
    'Usage: xpotato-hub.exe --data <existing JSON file> [--port <0 or 1024-65535>] [--device-profiles <absolute local JSON file>]',
    '       xpotato-hub.exe init --data <absolute new JSON file>',
    '       xpotato-hub.exe recover-snapshot --from <absolute local backup path>',
    '       xpotato-hub.exe inspect-backup WORKSPACE_ID',
    '       xpotato-hub.exe list-ci-repair-candidates <database-path> [limit (1-100)]',
    '       xpotato-hub.exe intake capture PRIVATE_DIR COMMAND_ID | get PRIVATE_DIR CANDIDATE_ID | list PRIVATE_DIR [AFTER_ID] | prepare PRIVATE_DIR CANDIDATE_ID EXPECTED_VERSION | formalize PRIVATE_DIR CANDIDATE_ID EXPECTED_VERSION',
    '',
  ].join('\n'));
  assertSeaStderr(help.stderr);
  assert.equal(run([]).status, 1);
  const missing = run(['--data', join(work, 'private-file.json'), '--port', '0']);
  assert.equal(missing.status, 1);
  assert.match(missing.stderr, /must exist/);
  assert.doesNotMatch(missing.stdout + missing.stderr, /private-file/);
}));

test('SEA inspects only a matching logical backup and leaves the fixture directory empty', { skip: !exe }, () => withTemp((work, env) => {
  const backup = exportBackup({ workspaceId: 'sample-owner', claimIds: ['sample-claim'], approvals: [], journal: [] });
  const result = runExe(work, env, ['inspect-backup', 'sample-owner'], Buffer.from(backup));
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), {
    version: 1,
    counts: { claims: 1, approvals: 0, journal: 0 },
    validation: { contract: 'verified', workspaceScope: 'matched' },
  });
  const denied = runExe(work, env, ['inspect-backup', 'other-owner'], Buffer.from(backup));
  assert.equal(denied.status, 1, denied.stderr);
  assert.equal(denied.stdout, '');
  assert.match(denied.stderr, /Backup does not match the expected workspace\./);
  assert.doesNotMatch(denied.stderr, /sample-owner|other-owner/);
  assert.deepEqual(readdirSync(work), []);
}));

test('SEA lists existing candidate rows without creating a database or sidecars', { skip: !exe }, () => withTemp((work, env) => {
  const path = join(work, 'candidate #1.sqlite');
  const db = new DatabaseSync(path);
  try {
    initializeCiRepairRecorder(db);
    db.prepare('INSERT INTO ci_repair_candidates VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
      .run('10', '20', 104, 'a'.repeat(40), '30', 1, '50', '40', 100, 101, 'repairable');
  } finally {
    db.close();
  }
  const original = readFileSync(path);
  const result = runExe(work, env, ['list-ci-repair-candidates', path, '1']);
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout).map(row => row.check_run_id), ['50']);
  const missing = runExe(work, env, ['list-ci-repair-candidates', join(work, 'missing.sqlite')]);
  assert.equal(missing.status, 1, missing.stderr);
  assert.equal(missing.stdout, '');
  assert.match(missing.stderr, /Could not list CI repair candidates from the existing database\./);
  assert.doesNotMatch(missing.stderr, /missing\.sqlite/);
  assert.deepEqual(readdirSync(work), ['candidate #1.sqlite']);
  assert.deepEqual(readFileSync(path), original);
}));

test('SEA observation is disabled by default and cannot be enabled through argv or environment', { skip: !exe }, () => withTemp(async (work, env) => {
  const fixture = join(work, 'ledger.json');
  assert.equal(runExe(work, env, ['init','--data',fixture]).status,0);
  const original=readFileSync(fixture);
  const rejected=runExe(work,env,['--data',fixture,'--port','0','--worker-observation']);
  assert.equal(rejected.status,1);
  assert.doesNotMatch(rejected.stdout,/127\.0\.0\.1/u);
  const worker=spawn(resolve(exe),['--data',fixture,'--port','0'],{
    cwd:work,env:{...env,HUB_WORKER_OBSERVATION:'1'},windowsHide:true,stdio:['ignore','pipe','ignore'] });
  const lines=createInterface({input:worker.stdout});
  try {
    const line=await Promise.race([once(lines,'line').then(([value])=>value),
      once(worker,'exit').then(()=>null)]);
    const address=line?.match(/http:\/\/127\.0\.0\.1:\d+\//u)?.[0];
    assert.ok(address);
    const refused=await fetch(new URL('runner/v1/observation',address),{
      method:'POST',headers:{'content-type':'application/json'},body:'{}' });
    assert.equal(refused.status,405);
    const mcp = await fetch(new URL('mcp',address), {
      method:'POST', headers:{'content-type':'application/json',authorization:'Bearer fixture-only'},
      body:'{}',
    });
    assert.equal(mcp.status,405);
    assert.deepEqual(readFileSync(fixture),original);
  } finally {
    lines.close();
    if(worker.exitCode===null && worker.signalCode===null) {
      const exited=once(worker,'exit'); worker.kill(); await exited;
    }
  }
}));
test('SEA executable captures and reads a local intake note', { skip: !exe }, () => withTemp((work, env) => {
  const privateDir = realpathSync.native(work);
  const run = (action, args = [], input) => runExe(work, env, ['intake', action, privateDir, ...args], input);

  const missing = run('list');
  assert.equal(missing.status, 1, missing.stderr);
  assert.equal(missing.stdout, '');
  assert.match(missing.stderr, /^intake-store-unavailable\r?$/m);
  assert.deepEqual(readdirSync(work), []);

  const invalid = run('prepare', ['a'.repeat(64)]);
  assert.equal(invalid.status, 2, invalid.stderr);
  assert.equal(invalid.stdout, '');
  assert.match(invalid.stderr, / capture PRIVATE_DIR COMMAND_ID \| get PRIVATE_DIR CANDIDATE_ID \| list PRIVATE_DIR \[AFTER_ID\] \| prepare PRIVATE_DIR CANDIDATE_ID EXPECTED_VERSION \| formalize PRIVATE_DIR CANDIDATE_ID EXPECTED_VERSION\r?$/m);

  const note = 'Revise the sample guide';
  const captured = run('capture', ['sea-test-note'], note + '\n');
  assert.equal(captured.status, 0, captured.stderr);
  const { candidate } = JSON.parse(captured.stdout);
  assert.match(candidate.candidateId, /^[a-f0-9]{64}$/);
  assert.equal(candidate.excerpt, note);

  const listed = run('list');
  assert.equal(listed.status, 0, listed.stderr);
  assert.deepEqual(JSON.parse(listed.stdout), { candidateIds: [candidate.candidateId], nextCursor: null });

  const dataPath = join(work, 'tasks.json');
  const initialized = runExe(work, env, ['init', '--data', dataPath]);
  assert.equal(initialized.status, 0, initialized.stderr);
  const original = readFileSync(dataPath);
  assert.deepEqual(JSON.parse(original.toString('utf8')).tasks, []);

  const draft = { title: 'ガイドを改訂する' };
  const prepare = value => run('prepare', [candidate.candidateId, '0'], Buffer.from(JSON.stringify(value) + '\n', 'utf8'));
  const prepared = prepare(draft);
  assert.equal(prepared.status, 0, prepared.stderr);
  assert.deepEqual(JSON.parse(prepared.stdout), {
    preview: draft,
    missingFields: ['project', 'owner', 'nextAction'],
    version: 1,
  });

  const refused = run('formalize', [candidate.candidateId, '1']);
  assert.equal(refused.status, 1, refused.stderr);
  assert.equal(refused.stdout, '');
  assert.match(refused.stderr, /^intake-continuity-not-configured\r?$/m);

  const stale = prepare({});
  assert.equal(stale.status, 1, stale.stderr);
  assert.equal(stale.stdout, '');
  assert.match(stale.stderr, /^intake-draft-version-conflict 1\r?$/m);

  const fetched = run('get', [candidate.candidateId]);
  assert.equal(fetched.status, 0, fetched.stderr);
  const { candidate: saved } = JSON.parse(fetched.stdout);
  assert.equal(saved.candidateId, candidate.candidateId);
  assert.equal(saved.excerpt, note);
  assert.deepEqual(readFileSync(dataPath), original);
}));

test('SEA init rejects missing or invalid arguments and destinations', { skip: !exe }, () => withTemp((work, env) => {
  const dataPath = join(work, 'tasks.json');
  for (const args of [
    ['init'],
    ['init', '--data'],
    ['init', '--data', 'relative.json'],
    ['init', '--data', '\\drive-relative.json'],
    ['init', '--data', dataPath, '--port', '0'],
    ['init', '--data', work],
    ['init', '--data', join(work, 'missing-parent', 'tasks.json')],
  ]) {
    const result = runExe(work, env, args);
    assert.equal(result.status, 1, JSON.stringify(args));
    assert.equal(result.stdout, '');
    assert.match(result.stderr, /Usage:|Could not initialize Hub data/);
  }
  assert.deepEqual(readdirSync(work), []);
}));

test('SEA executable rejects a wildcard MCP scope without writing to stdout', { skip: !exe }, () => withTemp((work, env) => {
  const result = runExe(work, env, ['mcp', '--data', resolve(exe), '--task-id', '*'], '');
  assert.equal(result.status, 1);
  assert.equal(result.stdout, '');
  assert.match(result.stderr, /explicit task IDs are required/);
  assert.deepEqual(readdirSync(work), []);
}));

test('SEA executable serves scoped read-only MCP over stdio', { skip: !exe || !mcpData }, () => withTemp((work, env) => {
  const original = readFileSync(resolve(mcpData));
  const { tasks } = JSON.parse(original.toString('utf8'));
  assert.equal(tasks.length, 2, 'Use a synthetic Hub fixture with exactly two tasks.');
  const [allowed, outsideScope] = tasks.map(task => task.id);
  assert.ok(allowed && outsideScope && allowed !== outsideScope);
  const unknown = 'missing-sea-test-task';
  assert.ok(unknown !== allowed && unknown !== outsideScope);

  const dataPath = join(work, 'tasks.json');
  writeFileSync(dataPath, original, { flag: 'wx' });
  const args = ['mcp', '--data', dataPath, '--task-id', allowed];
  const handshake = [
    {
      jsonrpc: '2.0', id: 1, method: 'initialize',
      params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'sea-test', version: '1' } },
    },
    { jsonrpc: '2.0', method: 'notifications/initialized' },
  ];

  function exchange(requests) {
    const input = [...handshake, ...requests].map(message => JSON.stringify(message) + '\n').join('');
    const result = runExe(work, env, args, input);
    assert.equal(result.status, 0, result.stderr);
    assertSeaStderr(result.stderr);
    const lines = result.stdout.split('\n');
    assert.equal(lines.pop(), '');
    assert.equal(lines.length, requests.length + 1);
    const [initialized, ...responses] = lines.map(line => JSON.parse(line));
    assert.equal(initialized.jsonrpc, '2.0');
    assert.equal(initialized.id, 1);
    assert.equal(typeof initialized.result?.protocolVersion, 'string');
    for (const [index, response] of responses.entries()) {
      assert.equal(response.jsonrpc, '2.0');
      assert.equal(response.id, requests[index].id);
    }
    assert.deepEqual(readdirSync(work), ['tasks.json']);
    assert.deepEqual(readFileSync(dataPath), original);
    return responses;
  }

  const [listed] = exchange([{ jsonrpc: '2.0', id: 2, method: 'tools/list' }]);
  assert.equal(listed.error, undefined);
  assert.deepEqual(listed.result?.tools.map(({ name }) => name), ['hub_tasks_list']);

  const calls = [
    { name: 'hub_tasks_list', arguments: {} },
    { name: 'hub_tasks_list', arguments: { taskId: outsideScope } },
    { name: 'hub_tasks_list', arguments: { taskId: unknown } },
    { name: 'hub_tasks_update', arguments: { taskId: allowed, title: 'Unexpected update' } },
  ];
  const [scoped, denied, missing, mutation] = exchange(calls.map((params, index) => ({
    jsonrpc: '2.0', id: index + 3, method: 'tools/call', params,
  })));
  assert.equal(scoped.error, undefined);
  assert.ok(scoped.result && scoped.result.isError !== true);
  assert.deepEqual(scoped.result.structuredContent?.tasks, [{ id: allowed, executionState: 'unregistered' }]);

  assert.ok(denied.error || denied.result?.isError === true, 'Expected out-of-scope task arguments to be rejected.');
  assert.ok(missing.error || missing.result?.isError === true, 'Expected nonexistent task arguments to be rejected.');
  assert.ok(mutation.error || mutation.result?.isError === true, 'Expected the mutation attempt to be rejected.');
}));

async function withServed(work, env, dataPath, check, extraArgs = []) {
  const child = spawn(resolve(exe), ['--data', dataPath, '--port', '0', ...extraArgs], {
    cwd: work, env, stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true,
  });
  const closed = new Promise(resolveClose => child.once('close', resolveClose));
  const output = createInterface({ input: child.stdout });
  try {
    const [line] = await Promise.race([
      once(output, 'line', { signal: AbortSignal.timeout(10_000) }),
      once(child, 'exit').then(([code]) => { throw new Error(`Executable exited before readiness (${code}).`); }),
    ]);
    assert.match(line, /^Xpotato Hub: http:\/\/127\.0\.0\.1:\d+\/project\/$/);
    const base = new URL(line.slice('Xpotato Hub: '.length)).origin;
    await check((path, options) => fetch(base + path, { signal: AbortSignal.timeout(5_000), ...options }));
  } finally {
    output.close();
    if (child.pid && child.exitCode === null && child.signalCode === null) child.kill();
    await closed;
  }
}

async function assertServed(work, env, dataPath, expectedTasks) {
  await withServed(work, env, dataPath, async request => {
    for (const method of ['GET', 'HEAD']) {
      const root = await request('/', { method, redirect: 'manual' });
      assert.equal(root.status, 302);
      assert.equal(root.headers.get('location'), '/project/');
    }
    for (const path of ['/index.html', '/app.mjs', '/model.mjs']) {
      assert.equal((await request(path)).status, 404, path);
    }
    for (const path of ['/management', '/management.mjs', '/style.css', '/api/tasks',
      '/project/', '/project/app.mjs', '/project/application/ui-source.mjs',
      '/project/ui/branch-diagram.mjs', '/project/ui/branch.css']) {
      const response = await request(path);
      assert.equal(response.status, 200, path);
      if (path === '/api/tasks') {
        const { tasks } = await response.json();
        assert.ok(Array.isArray(tasks));
        if (expectedTasks !== undefined) assert.deepEqual(tasks, expectedTasks);
      } else {
        const body = await response.text();
        assert.ok(body.length > 0, path);
        if (path === '/project/') assert.match(body, /<!doctype html>/i);
        if (path === '/project/' || path === '/management') assert.doesNotMatch(body, /desk-link|タスクデスクへ/);
        if (path === '/project/application/ui-source.mjs') {
          assert.doesNotMatch(body, /ui-fixture\.mjs|createFixtureSource|source\s*===\s*['"]fixture['"]/);
        }
      }
    }
    const source = await request('/project/ui-source.json');
    assert.equal(source.status, 200);
    assert.equal(source.headers.get('cache-control'), 'no-store');
    const projection = await source.json();
    assert.equal(projection.version, 1);
    assert.equal(projection.source, 'local');
    assert.ok(Array.isArray(projection.catalog.projects));
    if (expectedTasks !== undefined) {
      assert.deepEqual(projection.catalog.tasks.map(task => task.id), expectedTasks.map(task => task.id));
    }
    for (const task of projection.catalog.tasks) {
      assert.deepEqual(Object.keys(task), ['id', 'title', 'projectId', 'hubTaskId', 'ledgerStatus']);
    }
    for (const path of ['/project/demo.mjs', '/project/api/demo.json',
      '/project/adapters/synthetic.mjs', '/project/adapters/history-demo.mjs',
      '/project/adapters/ui-fixture.mjs', '/project/simulation/ui/lab.mjs',
      '/project/simulation/ui/lab.css']) {
      const response = await request(path);
      assert.equal(response.status, 404, path);
      assert.doesNotMatch(await response.text(), /"source"\s*:\s*"fixture"/, path);
    }
  });
}

test('SEA executable mounts task-scoped GitHub review only for a trusted repository', { skip: !exe || !mcpData }, () => withTemp(async (work, env) => {
  const ledger = JSON.parse(readFileSync(resolve(mcpData), 'utf8'));
  assert.equal(ledger.tasks.length, 2, 'Use a synthetic Hub fixture with exactly two tasks.');
  const [trusted, other] = ledger.tasks;
  for (const task of ledger.tasks) assert.match(task.id, /^[a-z0-9][a-z0-9-]{1,79}$/);
  const missingTask = 'missing-sea-review-task';
  assert.equal(new Set([trusted.id, other.id, missingTask]).size, 3);

  const repo = 'fixture-owner/trusted-repo';
  trusted.sourceUrl = `https://github.com/${repo}/pull/42`;
  other.sourceUrl = 'https://github.com/fixture-owner/other-repo/pull/42';
  const dataPath = join(work, 'review-tasks.json');
  const original = Buffer.from(JSON.stringify(ledger));
  writeFileSync(dataPath, original, { flag: 'wx' });

  // Only serve static assets and exercise local scope checks. The fixture needs no GitHub API calls.
  const isolatedEnv = { SystemRoot: env.SystemRoot, TMP: env.TMP, TEMP: env.TEMP, PATH: '' };
  const reviewPath = (task, pr = 42) => `/local-review/review.html?${new URLSearchParams({ source: 'github', pr: String(pr), task })}`;
  const trustedPath = reviewPath(trusted.id);
  await withServed(work, isolatedEnv, dataPath, async request => {
    const tasks = await request('/api/tasks');
    assert.equal(tasks.status, 200);
    assert.equal(tasks.headers.get('X-Hub-Local-Review-Repo'), null);
    await tasks.text();
    for (const path of [trustedPath, '/local-review/review.mjs']) {
      const response = await request(path);
      assert.equal(response.status, 404, path);
      await response.text();
    }
  });

  await withServed(work, { ...isolatedEnv, HUB_LOCAL_REVIEW_REPOSITORY: repo }, dataPath, async request => {
    const tasks = await request('/api/tasks');
    assert.equal(tasks.status, 200);
    assert.equal(tasks.headers.get('X-Hub-Local-Review-Repo'), repo);
    await tasks.text();

    for (const path of [reviewPath(trusted.id, 43), reviewPath(other.id), reviewPath(missingTask)]) {
      const response = await request(path);
      assert.equal(response.status, 404, path);
      await response.text();
    }
    const write = await request(trustedPath, { method: 'POST' });
    assert.equal(write.status, 405);
    assert.equal(write.headers.get('Allow'), 'GET, HEAD');
    await write.text();

    const page = await request(trustedPath);
    assert.equal(page.status, 200);
    assert.match(page.headers.get('Content-Type') ?? '', /^text\/html\b/);
    const html = await page.text();
    assert.match(html, /id="github-review"/);
    assert.match(html, /レビューポリシーは未確認です。レビュー判定は送信していません。/);
    assert.match(html, /\bid="github-review-files-button"/);
    assert.match(html, /\bid="github-review-intake" hidden\b/);
    for (const route of ['intake', 'intake-operator']) {
      const disabled = await request('/local-review/api/' + route, { method: 'POST' });
      assert.equal(disabled.status, 405);
      await disabled.text();
    }

    for (const [asset, type] of [
      ['review.mjs', /javascript/],
      ['ui/github-review.mjs', /javascript/],
      ['domain/github-review.mjs', /javascript/],
      ['styles.css', /^text\/css\b/],
      ['ui/progress.css', /^text\/css\b/],
      ['ui/github-review.css', /^text\/css\b/],
    ]) {
      const response = await request(`/local-review/${asset}`);
      assert.equal(response.status, 200, asset);
      assert.match(response.headers.get('Content-Type') ?? '', type, asset);
      assert.ok((await response.text()).length > 0, asset);
    }
    for (const asset of ['ui/review-context.mjs', 'simulation/ui/lab.mjs', 'simulation/ui/lab.css']) {
      const response = await request(`/local-review/${asset}`);
      assert.equal(response.status, 404, asset);
      assert.doesNotMatch(await response.text(), /"source"\s*:\s*"fixture"/, asset);
    }
  });
  assert.deepEqual(readFileSync(dataPath), original);
}));

test('SEA executable serves the embedded UI and explicit data over IPv4 loopback', { skip: !exe || !data }, () => withTemp((work, env) => (
  assertServed(work, env, resolve(data))
)));

test('SEA executable accepts an explicit local display configuration without a Runner ledger', { skip: !exe }, () => withTemp(async (work, env) => {
  const dataPath = join(work, 'empty tasks.json');
  const profilePath = join(work, 'device profiles.json');
  assert.equal(runExe(work, env, ['init', '--data', dataPath]).status, 0);
  const original = readFileSync(new URL('../../test/fixtures/device-profiles.json', import.meta.url));
  writeFileSync(profilePath, original, { flag: 'wx' });
  const isolatedEnv = { SystemRoot: env.SystemRoot, TMP: env.TMP, TEMP: env.TEMP, PATH: '' };
  await withServed(work, isolatedEnv, dataPath, async request => {
    const response = await request('/api/local/runner-management');
    assert.equal(response.status, 200);
    const snapshot = await response.json();
    assert.equal(snapshot.status, 'not-configured');
    assert.equal(snapshot.endpoints.length, 4);
    assert.equal(snapshot.endpoints[0].profile.kind, 'cloud');
    assert.equal(snapshot.endpoints[1].profile.measurement.cpuPercent, 0);
  }, ['--device-profiles', profilePath]);
  assert.deepEqual(readFileSync(profilePath), original);
}));

test('SEA ordinary viewer reads an explicitly configured schedule ledger without granting writes', { skip: !exe }, () => withTemp(async (work, env) => {
  const { openHub } = await import('../../apps/local-runner/storage.mjs');
  const dataPath = join(work, 'tasks.json');
  const ledger = join(work, 'runner ledger.sqlite');
  assert.equal(runExe(work, env, ['init', '--data', dataPath]).status, 0);
  const hub = openHub(ledger);
  try {
    const identity = { fingerprint: 'fixture', validFrom: Date.now() - 1000, validTo: Date.now() + 3600_000 };
    hub.join(identity, hub.invite('fixture-runner').token);
    hub.approve('fixture-runner', identity.fingerprint);
    const isolatedEnv = { SystemRoot: env.SystemRoot, TMP: work, TEMP: work, PATH: '', HUB_RUNNER_SCHEDULE_DB: ledger };
    await withServed(work, isolatedEnv, dataPath, async request => {
      assert.equal((await request('/management/schedules')).status, 200);
      assert.equal((await request('/management/schedules.mjs')).status, 200);
      const path = '/api/local/schedules';
      const response = await request(path);
      assert.equal(response.status, 200);
      assert.deepEqual((await response.json()).runners, ['fixture-runner']);
      const headers = { Origin: new URL(response.url).origin, 'Content-Type': 'application/json' };
      const create = await request(path, { method: 'POST', headers, body: JSON.stringify({
        scheduleId: 'sea-sum', runner: 'fixture-runner', firstUtc: new Date().toISOString(), intervalSeconds: '60',
      }) });
      assert.equal(create.status, 405);
      assert.equal(create.headers.get('Allow'), 'GET, HEAD');
      const pause = await request(path, { method: 'PATCH', headers, body: JSON.stringify({ scheduleId: 'sea-sum' }) });
      assert.equal(pause.status, 405);
      assert.deepEqual(hub.listSchedules(), []);
    });
  } finally {
    hub.close();
  }
}));

test('SEA init creates a blank Hub file once and Web serves it', { skip: !exe }, () => withTemp(async (work, env) => {
  const dataPath = join(work, 'new hub.json');
  const args = ['init', '--data', dataPath];
  const initialized = runExe(work, env, args);
  assert.equal(initialized.status, 0, initialized.stderr);
  assert.equal(initialized.stdout, '');
  assertSeaStderr(initialized.stderr);

  const original = readFileSync(dataPath);
  const blank = JSON.parse(original.toString('utf8'));
  assert.equal(blank.seededAt, new Date(blank.seededAt).toISOString());
  assert.deepEqual(blank, {
    schemaVersion: 1,
    revision: 1,
    seededAt: blank.seededAt,
    updatedAt: blank.seededAt,
    sourceNote: '',
    sourceThread: null,
    tasks: [],
    history: [],
  });

  const repeated = runExe(work, env, args);
  assert.equal(repeated.status, 1);
  assert.equal(repeated.stdout, '');
  assert.match(repeated.stderr, /must name a new file/);
  assert.deepEqual(readFileSync(dataPath), original);
  assert.deepEqual(readdirSync(work), ['new hub.json']);

  await assertServed(work, env, dataPath, []);
}));

test('SEA enables configured review intake without exposing viewer writes', { skip: !exe || !mcpData }, () => withTemp(async (work, env) => {
  const ledger = JSON.parse(readFileSync(resolve(mcpData), 'utf8'));
  assert.ok(ledger.tasks.length > 0, 'Use synthetic tasks');
  const task = ledger.tasks[0];
  task.sourceUrl = 'https://github.com/fixture-owner/trusted-repo/pull/42';
  const dataPath = join(work, 'review-intake-tasks.json');
  writeFileSync(dataPath, JSON.stringify(ledger), { flag: 'wx' });
  // Entirely synthetic binding. No GitHub API route is requested.
  const isolated = { SystemRoot: env.SystemRoot, TMP: work, TEMP: work, PATH: '',
    HUB_LOCAL_REVIEW_REPOSITORY: 'fixture-owner/trusted-repo',
    HUB_REVIEW_INTAKE_DB: join(work, 'intake.db'),
    HUB_REVIEW_INTAKE_OPERATOR_KEY: 'f'.repeat(64), HUB_REVIEW_INTAKE_TASK_ID: task.id,
    HUB_GITHUB_LIVE_REVIEW_ENABLED: '1', HUB_GITHUB_CANARY_ENABLED: '1',
    HUB_GITHUB_INSTALLATION_ID: '10', HUB_GITHUB_REPOSITORY_ID: '20', HUB_GITHUB_OWNER_ID: '30',
    HUB_GITHUB_TOKEN_INSTALLATION_ID: '10', HUB_GITHUB_INSTALLATION_TOKEN: 'opaque-fixture-value',
    HUB_GITHUB_TOKEN_EXPIRES_AT: '2099-01-01T00:00:00Z' };
  const malformed = runExe(work, { ...isolated, HUB_REVIEW_INTAKE_OPERATOR_KEY: 'bad' },
    ['--data', dataPath, '--port', '0']);
  assert.equal(malformed.status, 1);
  assert.match(malformed.stderr, /Could not configure local review/);
  assert.doesNotMatch(malformed.stderr, /intake\.db|\bbad\b/);
  await withServed(work, isolated, dataPath, async request => {
    for (const path of ['/api/tasks', '/local-review/review.html?source=github&pr=42&task=' + encodeURIComponent(task.id) + '',
      '/local-review/review.mjs']) {
      const response = await request(path);
      assert.equal(response.status, 200, path);
      await response.arrayBuffer();
    }
    for (const route of ['intake', 'intake-operator']) {
      const response = await request('/local-review/api/' + route, { method: 'POST' });
      assert.equal(response.status, 405, route);
      await response.arrayBuffer();
    }
  });
}));
