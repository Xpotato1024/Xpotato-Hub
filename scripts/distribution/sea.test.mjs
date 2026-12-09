import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, parse, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { pathToFileURL } from 'node:url';

const exe = process.platform === 'win32' && process.env.HUB_SEA_TEST_EXE;
const data = process.env.HUB_SEA_TEST_DATA;
const mcpData = process.env.HUB_SEA_TEST_MCP_DATA;
const verifierHash = process.env.HUB_SEA_TEST_VERIFIER_SHA256;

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
    '       xpotato-hub.exe provider [--port <0 or 1024-65535>]',
    '       xpotato-hub.exe diagnose-runner --data <existing JSON file> [--port <0 or 1024-65535>]',
    '       xpotato-hub.exe init --data <absolute new JSON file>',
    '       xpotato-hub.exe intake capture PRIVATE_DIR COMMAND_ID | get PRIVATE_DIR CANDIDATE_ID',
    '',
  ].join('\n'));
  assertSeaStderr(help.stderr);
  assert.equal(run([]).status, 1);
  const missing = run(['--data', join(work, 'private-file.json'), '--port', '0']);
  assert.equal(missing.status, 1);
  assert.match(missing.stderr, /must exist/);
  assert.doesNotMatch(missing.stdout + missing.stderr, /private-file/);
}));

test('stock SEA provider mode refuses unprovisioned startup and caller-selected data', { skip: !exe }, () => withTemp((work, env) => {
  const isolated = Object.fromEntries(Object.entries(env).filter(([name]) => !/^HUB_/iu.test(name)));
  const denied = runExe(work, isolated, ['provider', '--port', '0']);
  assert.equal(denied.status, 1);
  assert.equal(denied.stdout, '');
  assert.match(denied.stderr, /Could not start installed provider mode/u);
  const callerData = runExe(work, isolated, ['provider', '--data', join(work, 'tasks.json')]);
  assert.equal(callerData.status, 1);
  assert.equal(callerData.stdout, '');
  assert.match(callerData.stderr, /Usage:/u);
  assert.deepEqual(readdirSync(work), []);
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

test('SEA intake replays and reads the same private candidate across executable launches', { skip: !exe }, () => withTemp((work, env) => {
  const inbox = join(work, 'owner-inbox');
  mkdirSync(inbox);
  // Set the fixture's ACL before launching the executable, even on shared CI temp.
  const powershell = join(env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const restrictInbox = `
    $ErrorActionPreference = 'Stop'
    $owner = [Security.Principal.WindowsIdentity]::GetCurrent().User
    $acl = [Security.AccessControl.DirectorySecurity]::new()
    $acl.SetAccessRuleProtection($true, $false)
    $acl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new(
      $owner, 'FullControl', 'ContainerInherit, ObjectInherit', 'None', 'Allow'))
    $directory = [IO.DirectoryInfo]::new($env:HUB_SEA_FIXTURE_INBOX)
    $directory.SetAccessControl($acl)

    $actual = $directory.GetAccessControl([Security.AccessControl.AccessControlSections]::Access)
    $rules = $actual.GetAccessRules($true, $true, [Security.Principal.SecurityIdentifier])
    if (-not $actual.AreAccessRulesProtected -or $rules.Count -ne 1 -or
        -not $rules[0].IdentityReference.Equals($owner) -or
        $rules[0].IsInherited -or $rules[0].AccessControlType -ne 'Allow' -or
        $rules[0].FileSystemRights -ne 'FullControl' -or
        $rules[0].InheritanceFlags -ne 'ContainerInherit, ObjectInherit' -or
        $rules[0].PropagationFlags -ne 'None') {
      throw 'SEA intake fixture must have a protected ACL granting inheritable full control only to the current user.'
    }
  `;
  const acl = spawnSync(powershell, ['-NoProfile', '-NonInteractive', '-Command', restrictInbox], {
    cwd: work, env: { ...env, HUB_SEA_FIXTURE_INBOX: inbox }, encoding: 'utf8', timeout: 10_000, windowsHide: true,
  });
  assert.ifError(acl.error);
  assert.equal(acl.status, 0, acl.stderr);

  const intakeEnv = {
    ...env, HUB_REVIEW_REGISTERED_PORT: 'invalid', NODE_DEBUG: 'net,child_process',
  };
  const run = (args, input = '') => {
    const result = runExe(work, intakeEnv, ['intake', ...args], input);
    // Node may trace reads from piped stdin; only check for network and process activity.
    assert.doesNotMatch(result.stderr, /^(?:NET \d+: (?:createConnection|connect[:/]|pipe |bind to|setupListenHandle|listen )|CHILD_PROCESS \d+: spawn)/m);
    return result;
  };

  const note = '架空の案内を一枚だけ直す';
  const commandId = 'synthetic-sea-1';
  const malformed = run(['capture', inbox, commandId, 'extra'], note);
  assert.equal(malformed.status, 2);
  assert.equal(malformed.stdout, '');
  assert.match(malformed.stderr, /^xpotato-hub\.exe intake capture PRIVATE_DIR COMMAND_ID \| get PRIVATE_DIR CANDIDATE_ID$/m);
  const invalidInbox = run(['capture', parse(inbox).root, commandId], note);
  assert.equal(invalidInbox.status, 1);
  assert.equal(invalidInbox.stdout, '');
  assert.match(invalidInbox.stderr, /^intake-store-unavailable$/m);
  assert.deepEqual(readdirSync(inbox), []);

  const capture = ['capture', inbox, commandId];
  const first = run(capture, note + '\r\n');
  assert.equal(first.status, 0, first.stderr);
  const { candidate } = JSON.parse(first.stdout);
  assert.match(candidate.candidateId, /^[a-f0-9]{64}$/);
  assert.equal(candidate.kind, 'self-note');
  assert.equal(candidate.scopeId, 'inbox:personal');
  assert.equal(candidate.excerpt, note);

  const replay = run(capture, note);
  assert.equal(replay.status, 0, replay.stderr);
  assert.equal(replay.stdout, first.stdout);
  const conflict = run(capture, '架空の別件');
  assert.equal(conflict.status, 1);
  assert.equal(conflict.stdout, '');
  assert.match(conflict.stderr, /^intake-command-conflict$/m);
  const saved = run(['get', inbox, candidate.candidateId]);
  assert.equal(saved.status, 0, saved.stderr);
  assert.equal(saved.stdout, first.stdout);

  assert.deepEqual(readdirSync(work), ['owner-inbox']);
  assert.deepEqual(readdirSync(inbox), ['intake.sqlite']);
  const db = new DatabaseSync(join(inbox, 'intake.sqlite'), { readOnly: true });
  try {
    assert.equal(db.prepare('SELECT count(*) AS count FROM intake_capture_candidate').get().count, 1);
    assert.equal(db.prepare('SELECT count(*) AS count FROM intake_capture_receipt').get().count, 1);
  } finally {
    db.close();
  }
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
    const startup = await request('/management', { method: 'HEAD' });
    assert.equal(startup.status, 200);
    assert.equal(startup.headers.get('X-Hub-Provider-Startup'),
      'v1; runner-review=not-configured; owner-binding=unverified; provider-grants=unverified; observations=unavailable');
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
    assert.equal((await request('/project/adapters/ui-fixture.mjs')).status, 404);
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
      ['ui/review-context.mjs', /javascript/],
      ['simulation/ui/lab.mjs', /javascript/],
      ['styles.css', /^text\/css\b/],
      ['ui/progress.css', /^text\/css\b/],
      ['simulation/ui/lab.css', /^text\/css\b/],
      ['ui/github-review.css', /^text\/css\b/],
    ]) {
      const response = await request(`/local-review/${asset}`);
      assert.equal(response.status, 200, asset);
      assert.match(response.headers.get('Content-Type') ?? '', type, asset);
      assert.ok((await response.text()).length > 0, asset);
    }
  });
  assert.deepEqual(readFileSync(dataPath), original);
}));

test('SEA executable serves the embedded UI and explicit data over IPv4 loopback', { skip: !exe || !data }, () => withTemp((work, env) => (
  assertServed(work, env, resolve(data))
)));

test('SEA extracts the staged verifier ESM from the installed executable', { skip: !exe || !data || !verifierHash },
  () => withTemp((work, env) => withServed(work, env, resolve(data), async () => {
    const unpacked = readdirSync(work).filter(name => name.startsWith('hub-sea-run-'));
    assert.equal(unpacked.length, 1);
    const bundle = join(work, unpacked[0], 'apps/local-hub/vendor/passkey-verifier.mjs');
    assert.equal(createHash('sha256').update(readFileSync(bundle)).digest('hex').toUpperCase(), verifierHash);
    const verifier = await import(pathToFileURL(bundle));
    assert.deepEqual(Object.keys(verifier).sort(), [
      'generateAuthenticationOptions', 'generateRegistrationOptions',
      'verifyAuthenticationResponse', 'verifyRegistrationResponse',
    ]);
    const options = await verifier.generateAuthenticationOptions({ rpID: 'hub.example.test' });
    assert.equal(options.rpId, 'hub.example.test');
  })));

test('SEA Web rejects incomplete registered Runner configuration without serving data', { skip: !exe }, () => withTemp((work, env) => {
  const dataPath = join(work, 'tasks.json');
  assert.equal(runExe(work, env, ['init', '--data', dataPath]).status, 0);
  const original = readFileSync(dataPath);
  const result = runExe(work, { ...env, HUB_REVIEW_REGISTERED_QUEUE_DB: join(work, 'unused.sqlite') },
    ['--data', dataPath, '--port', '0']);
  assert.equal(result.status, 1);
  assert.equal(result.stdout, '');
  const message = 'Could not configure registered Runner review. Check the complete local bridge configuration.';
  assert.ok(result.stderr.split(/\r?\n/u).includes(message));
  assertSeaStderr(result.stderr.replace(message + '\n', ''));
  assert.deepEqual(readFileSync(dataPath), original);
  assert.deepEqual(readdirSync(work), ['tasks.json']);
}));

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

test('SEA localhost schedule management uses the explicitly configured Runner ledger', { skip: !exe }, () => withTemp(async (work, env) => {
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
      assert.equal(create.status, 200);
      assert.equal(hub.listSchedules('sea-sum').schedule.enabled, true);
      const pause = await request(path, { method: 'PATCH', headers, body: JSON.stringify({ scheduleId: 'sea-sum' }) });
      assert.equal(pause.status, 200);
      assert.equal(hub.listSchedules('sea-sum').schedule.enabled, false);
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
