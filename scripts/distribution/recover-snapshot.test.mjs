import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { createInterface } from 'node:readline';

const exe = process.env.HUB_SEA_TEST_EXE;
const stderrLimit = 4096;
const safeDiagnostics = [
  'Could not recover a safe task snapshot.',
  'must exist',
  'Single executable application is an experimental feature',
  '実行台帳の形式が不正です',
  '実行台帳の上限を超えています',
  '実行task ID重複',
  '実行項目の形式が不正です',
  'command履歴の形式が不正です',
  'event履歴の形式が不正です',
];

function stderrMessage(stderr, truncated = false) {
  const sample = (stderr ?? '').slice(0, stderrLimit);
  const known = safeDiagnostics.filter(message => sample.includes(message));
  const detail = known.join(' | ') || (sample ? '[redacted]' : '(empty)');
  const suffix = truncated || stderr?.length > stderrLimit ? ' [truncated]' : '';
  return `Hub stderr: ${detail}${suffix}`;
}

async function boot(path, cwd, env) {
  const child = spawn(resolve(exe), ['--data', path, '--port', '0'], {
    cwd, env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true,
  });
  const closed = new Promise(resolveClose => child.once('close', (code, signal) => resolveClose([code, signal])));
  let processError = false;
  child.on('error', () => { processError = true; });
  const lines = createInterface({ input: child.stdout });
  const stderr = Buffer.alloc(stderrLimit);
  let stderrLength = 0;
  let stderrTruncated = false;
  child.stderr.on('data', chunk => {
    const length = Math.min(chunk.length, stderr.length - stderrLength);
    chunk.copy(stderr, stderrLength, 0, length);
    stderrLength += length;
    stderrTruncated ||= length < chunk.length;
  });
  const diagnostic = () => stderrMessage(stderr.toString('utf8', 0, stderrLength), stderrTruncated);
  try {
    const [line] = await Promise.race([
      once(lines, 'line', { signal: AbortSignal.timeout(10_000) }).catch(() => {
        throw new Error(`Hub readiness output failed or timed out\n${diagnostic()}`);
      }),
      closed.then(([code, signal]) => {
        const reason = processError ? 'process error' : code ?? signal;
        throw new Error(`Hub exited before listening (${reason})\n${diagnostic()}`);
      }),
    ]);
    const url = /^Xpotato Hub: (http:\/\/127\.0\.0\.1:\d+)\/project\/$/.exec(line);
    assert.ok(url, `Unexpected Hub readiness line\n${diagnostic()}`);
    const response = await fetch(`${url[1]}/api/tasks`, { signal: AbortSignal.timeout(10_000) }).catch(() => {
      throw new Error(`GET /api/tasks failed\n${diagnostic()}`);
    });
    assert.equal(response.status, 200, diagnostic());
    return await response.json().catch(() => {
      throw new Error(`GET /api/tasks returned invalid JSON\n${diagnostic()}`);
    });
  } finally {
    lines.close();
    if (child.pid && child.exitCode === null && child.signalCode === null) child.kill();
    await closed;
  }
}

test('recover-snapshot の出力は再起動後に旧実行権限なしで読める', { skip: !exe }, async () => {
  const tempRoot = await realpath(tmpdir());
  const dir = await realpath(await mkdtemp(join(tempRoot, 'hub-sea-recover-')));
  assert.equal(dirname(dir), tempRoot);
  assert.match(basename(dir), /^hub-sea-recover-[A-Za-z0-9]{6}$/);
  try {
    const scratch = join(dir, 'tmp');
    await mkdir(scratch);
    const env = { SystemRoot: process.env.SystemRoot, TEMP: scratch, TMP: scratch, PATH: '', NODE_NO_WARNINGS: '1' };
    const backup = join(dir, 'backup.json');
    const recovered = join(dir, 'recovered.json');
    const at = new Date().toISOString();
    const task = {
      id: 'demo-task', title: '復旧テスト', project: '検証',
      status: '完了', nextAction: '旧実行手順', owner: '旧担当',
      deadline: null, updatedAt: at, verifiedAt: at,
      sourceUrl: 'https://github.com/example/demo/pull/42',
      progressThread: 'https://chatgpt.com/c/00000000-0000-4000-8000-000000000042', progressRef: null,
      notes: '旧メモ', completionNote: '旧完了記録',
    };
    const snapshot = {
      schemaVersion: 1, revision: 2, seededAt: at, updatedAt: at,
      sourceNote: '旧バックアップ', sourceThread: null, tasks: [task],
      history: [{ revision: 2, at, reason: '旧履歴', before: null, after: task }],
      workflow: {
        version: 1, commands: [{ actorId: 'local-owner', commandId: 'prior-register', hash: 'a'.repeat(64), revision: 2 }], events: [],
        items: [{
          taskId: task.id, state: 'ready', environment: 'LLM-01', updatedAt: at, runs: [],
          authorizedKinds: ['agent'], executionApproved: true, scope: '旧実行範囲',
          approvalRef: '旧承認', nextAction: '旧指示', waiting: null,
        }],
      },
      dispatch: { assignment: '旧割当', credential: 'synthetic-secret' },
    };
    const original = Buffer.from(JSON.stringify(snapshot));
    await writeFile(backup, original, { flag: 'wx' });
    assert.equal((await boot(backup, dir, env)).workflow.items[0].executionApproved, true);
    const beforeScratch = (await readdir(scratch)).sort();
    const run = (...args) => spawnSync(resolve(exe), ['recover-snapshot', ...args], {
      cwd: dir, env, encoding: 'utf8', timeout: 10_000, maxBuffer: 64 * 1024, windowsHide: true,
    });
    const result = run('--from', backup);
    assert.ok(!result.error, `recover-snapshot execution failed\n${stderrMessage(result.stderr)}`);
    assert.equal(result.status, 0, stderrMessage(result.stderr));
    assert.ok(result.stderr === '', stderrMessage(result.stderr));
    assert.deepEqual((await readdir(dir)).sort(), ['backup.json', 'tmp']);
    assert.deepEqual((await readdir(scratch)).sort(), beforeScratch);
    const data = JSON.parse(result.stdout);
    assert.deepEqual(data, {
      schemaVersion: 1, revision: 1, seededAt: data.updatedAt, updatedAt: data.updatedAt,
      sourceNote: '', sourceThread: null, history: [],
      tasks: [{
        id: task.id, title: task.title, project: task.project,
        status: '未確認', nextAction: '復旧内容を確認する', owner: '未割当',
        deadline: null, updatedAt: data.updatedAt, verifiedAt: null,
        sourceUrl: null, progressThread: null, progressRef: null, notes: '', completionNote: '',
      }],
    });
    await writeFile(recovered, result.stdout, { flag: 'wx' });
    for (let launch = 1; launch <= 2; launch++) {
      assert.deepEqual(await boot(recovered, dir, env), data, `GET /api/tasks after launch ${launch}`);
    }
    assert.equal(await readFile(recovered, 'utf8'), result.stdout);
    assert.deepEqual(await readFile(backup), original);
    const invalid = join(dir, 'invalid.json');
    for (const body of ['{"tasks":', JSON.stringify({ ...snapshot, tasks: [] }), JSON.stringify({ ...snapshot, tasks: [task, task] })]) {
      await writeFile(invalid, body);
      const failure = run('--from', invalid);
      assert.ok(!failure.error, `recover-snapshot execution failed\n${stderrMessage(failure.stderr)}`);
      assert.equal(failure.status, 1, stderrMessage(failure.stderr));
      assert.ok(failure.stdout === '', 'Rejected recovery must produce empty stdout');
      assert.ok(failure.stderr === 'Could not recover a safe task snapshot.\n', stderrMessage(failure.stderr));
      assert.equal(await readFile(invalid, 'utf8'), body);
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
