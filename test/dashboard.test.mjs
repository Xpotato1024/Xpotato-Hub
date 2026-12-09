import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFile, lstat, mkdtemp, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import http from 'node:http';
import { createServer } from '../apps/local-hub/server.mjs';
import { loadData, writeData, mutate } from '../apps/local-hub/storage/store.mjs';
import { validateData, validateTask, filterTasks, stale, overdue, sortTasks } from '../public/model.mjs';
import { seed } from './fixture.mjs';
const fixture = () => structuredClone(seed.tasks.find(t => t.id === 'demo-unknown'));
test('原本: unknownは残件、正式/自主/年未確認の候補を保持', () => {
  assert.deepEqual(validateData(seed), []);
  assert.equal(seed.tasks.find(t => t.id === 'demo-unknown').status, '未確認');
  assert.equal(seed.tasks.find(t => t.id === 'demo-formal').deadline.kind, '正式');
  assert.equal(seed.tasks.find(t => t.id === 'demo-goal').deadline.kind, '自主目標');
  assert.equal(seed.tasks.find(t => t.id === 'demo-candidate').deadline.date, null);
  assert.ok(seed.tasks.filter(t => t.project === '計測').every(t => t.status !== '完了'));
});
test('schema: 完了根拠・安全なリンク・実在期限・ID重複を検証', () => {
  const t = fixture(); t.status = '完了'; t.verifiedAt = null;
  assert.ok(validateTask(t).some(e => e.includes('完了')));
  t.status = '未確認'; t.sourceUrl = 'javascript:alert(1)'; assert.ok(validateTask(t).length);
  t.sourceUrl = null; t.deadline = { kind: '正式', date: '2026-02-30', label: 'invalid' }; assert.ok(validateTask(t).length);
  const d = structuredClone(seed); d.tasks.push(structuredClone(d.tasks[0])); assert.ok(validateData(d).some(e => e.includes('重複')));
});
test('バックアップ検証CLI: 集計・エラー表示・入力ファイルの保持', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'task-desk-backup-'));
  const backup = join(dir, 'backup copy.json');
  const malformed = join(dir, 'malformed.json');
  const invalid = join(dir, 'invalid.json');
  const script = fileURLToPath(new URL('../scripts/data.mjs', import.meta.url));
  const run = (...args) => spawnSync(process.execPath, [script, 'validate-backup', ...args], {
    cwd: dir, encoding: 'utf8', timeout: 10_000, killSignal: 'SIGKILL',
  });
  const checkFailure = (args, message) => {
    const result = run(...args);
    assert.ifError(result.error);
    assert.equal(result.status, 1);
    assert.equal(result.stdout, '');
    assert.equal(result.stderr, `${message}\n`);
  };
  try {
    await writeData(backup, seed);
    await writeFile(malformed, '{"title":"private-fixture-marker",}', 'utf8');
    const invalidData = structuredClone(seed);
    invalidData.tasks.push(structuredClone(invalidData.tasks[0]));
    await writeFile(invalid, JSON.stringify(invalidData), 'utf8');
    const paths = [backup, malformed, invalid];
    const before = await Promise.all(paths.map(path => readFile(path)));
    const expected = `OK: ${seed.tasks.length} tasks / revision ${seed.revision} / ${seed.history.length} history entries\n`;
    for (const input of ['backup copy.json', backup]) {
      const result = run(input);
      assert.equal(result.status, 0);
      assert.equal(result.stdout, expected);
      assert.equal(result.stderr, '');
    }
    const usage = '使い方: node scripts/data.mjs validate-backup <backup-json>（ローカルパスを1つ指定）';
    checkFailure([], usage);
    checkFailure(['backup copy.json', 'other.json'], usage);
    checkFailure(['https://example.invalid/backup.json'], usage);
    checkFailure(['file:backup.json'], usage);
    checkFailure(['//server/share/backup.json'], usage);
    checkFailure(['\\\\server\\share\\backup.json'], usage);
    checkFailure(['\\\\?\\C:\\backup.json'], usage);
    checkFailure(['\\\\.\\NUL'], usage);
    checkFailure(['\\??\\C:\\backup.json'], usage);
    checkFailure(['missing-private-fixture.json'], 'バックアップファイルが見つかりません。');
    const invalidMessage = 'バックアップを読み込めないか、JSONデータが不正です。';
    checkFailure(['malformed.json'], invalidMessage);
    checkFailure(['invalid.json'], invalidMessage);
    checkFailure(['.'], invalidMessage);
    assert.deepEqual(await Promise.all(paths.map(path => readFile(path))), before);
    assert.deepEqual((await readdir(dir)).sort(), ['backup copy.json', 'invalid.json', 'malformed.json']);

    if (process.platform === 'linux') {
      await symlink(backup, join(dir, 'backup-link.json'));
      checkFailure(['backup-link.json'], invalidMessage);

      const fifo = join(dir, 'backup.fifo');
      const result = spawnSync('mkfifo', [fifo], { timeout: 10_000, killSignal: 'SIGKILL' });
      assert.ifError(result.error);
      assert.equal(result.status, 0);
      assert.ok((await lstat(fifo)).isFIFO());
      checkFailure(['backup.fifo'], invalidMessage);
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
test('filter / search / sort: 組合せと日本語検索', () => {
  const result = filterTasks(seed.tasks, { project: '授業', q: '統計', status: '未確認' });
  assert.deepEqual(result.map(t => t.id), ['demo-unknown']);
  assert.ok(filterTasks(seed.tasks).every(t => t.status !== '完了'));
  assert.ok(filterTasks(seed.tasks, { completed: true }).some(t => t.status === '完了'));
  assert.equal(filterTasks(seed.tasks, { q: '存在しないタスク' }).length, 0);
  const deadlines = sortTasks(seed.tasks.filter(t => t.deadline?.date), 'deadline');
  assert.equal(deadlines[0].id, 'demo-goal');
});
test('鮮度と期限超過: 7日境界・確認なし・完了の除外', () => {
  const t = fixture(), stamp = Date.parse(t.verifiedAt);
  assert.equal(stale(t, stamp + 7 * 86400000 - 1), false);
  assert.equal(stale(t, stamp + 7 * 86400000), true);
  t.verifiedAt = null; assert.equal(stale(t), true);
  t.deadline = { kind: '自主目標', date: '2026-10-09', label: 'goal' };
  assert.equal(overdue(t, '2026-10-09'), false); assert.equal(overdue(t, '2026-10-10'), true);
  t.status = '完了'; assert.equal(overdue(t, '2026-10-10'), false);
});
test('永続化: 変更前後の履歴・確認日の維持/明示更新・バックアップ・revision競合', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'task-desk-test-')); const path = join(dir, 'tasks.json');
  try {
    await writeData(path, seed);
    const t = fixture(); t.nextAction = '提出先で履歴を確認'; t.verifiedAt = new Date().toISOString();
    const first = await mutate(path, { revision: seed.revision, task: t, reason: '未確認の次actionを具体化', confirm: false });
    assert.equal(first.tasks.find(x => x.id === t.id).verifiedAt, fixture().verifiedAt);
    assert.equal(first.history.at(-1).before.nextAction, fixture().nextAction);
    assert.equal(first.history.at(-1).after.nextAction, t.nextAction);
    await assert.rejects(mutate(path, { revision: seed.revision, task: t, reason: '古い画面' }), e => e.status === 409);
    const second = await mutate(path, { revision: first.revision, task: t, reason: '提出履歴の未確認状態を確認', confirm: true });
    assert.ok(Date.parse(second.tasks.find(x => x.id === t.id).verifiedAt) > Date.parse(fixture().verifiedAt));
    const loaded = await loadData(path); assert.equal(loaded.revision, seed.revision + 2);
    assert.equal((await readdir(join(dir, 'backups'))).length, 2);
    assert.equal(loaded.tasks.find(x => x.id === t.id).status, '未確認');
  } finally { await rm(dir, { recursive: true, force: true }); }
});
test('HTTP: 読取・同一origin保存・作成・不正origin/Host・秘密ファイル非公開', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'task-desk-http-')), path = join(dir, 'tasks.json');
  await writeData(path, seed);
  const server = createServer(path); await new Promise(r => server.listen(0, '127.0.0.1', r));
  const origin = `http://127.0.0.1:${server.address().port}`;
  try {
    let r = await fetch(`${origin}/api/tasks`); assert.equal(r.status, 200); assert.ok(r.headers.get('content-security-policy').includes("frame-ancestors 'none'"));
    const initial = await r.json(); assert.equal(initial.tasks.length, seed.tasks.length);
    r = await fetch(`${origin}/data/tasks.json`); assert.equal(r.status, 404);
    const badHost = await new Promise((resolve, reject) => { const req = http.get(origin, { headers: { Host: 'evil.example' } }, res => { res.resume(); resolve(res.statusCode); }); req.on('error', reject); }); assert.equal(badHost, 403);
    const task = fixture(); task.id = 'test-http-create'; task.verifiedAt = null;
    const body = JSON.stringify({ revision: initial.revision, task, create: true, reason: 'test fixture', confirm: false });
    r = await fetch(`${origin}/api/tasks`, { method: 'PUT', headers: { 'Content-Type': 'application/json', Origin: 'https://evil.example' }, body }); assert.equal(r.status, 403);
    r = await fetch(`${origin}/api/tasks`, { method: 'PUT', headers: { 'Content-Type': 'application/json', Origin: origin }, body }); assert.equal(r.status, 200);
    const saved = await r.json(); assert.equal(saved.tasks.find(t => t.id === task.id).verifiedAt, null);
    assert.equal(saved.tasks.length, seed.tasks.length + 1);
    r = await fetch(`${origin}/api/tasks`, { method: 'PUT', headers: { 'Content-Type': 'application/json', Origin: origin }, body }); assert.equal(r.status, 409);

    const backupDir = join(dir, 'backups');
    const backups = await readdir(backupDir);
    assert.equal(backups.length, 1);
    const snapshotPath = join(backupDir, backups[0]);
    const snapshotBytes = await readFile(snapshotPath);
    const copyPath = join(dir, 'snapshot-copy.json');
    await copyFile(snapshotPath, copyPath);
    const snapshotServer = createServer(copyPath);
    await new Promise(r => snapshotServer.listen(0, '127.0.0.1', r));
    try {
      const snapshotOrigin = `http://127.0.0.1:${snapshotServer.address().port}`;
      const snapshot = await fetch(`${snapshotOrigin}/api/tasks`);
      assert.equal(snapshot.status, 200);
      assert.deepEqual(await snapshot.json(), initial);
    } finally {
      await new Promise(r => snapshotServer.close(r));
    }
    assert.deepEqual(await readFile(snapshotPath), snapshotBytes);

    r = await fetch(`${origin}/api/tasks`);
    assert.equal(r.status, 200);
    const latest = await r.json();
    assert.equal(latest.revision, initial.revision + 1);
    assert.deepEqual(latest, saved);
    const request = { revision: latest.revision, task: { ...task, title: '日本語の更新' }, reason: 'UTF-8分割境界の確認' };
    const payload = Buffer.from(JSON.stringify(request)); const split = payload.indexOf(Buffer.from('日')) + 1;
    const fragmented = await new Promise((resolve, reject) => {
      const req = http.request(`${origin}/api/tasks`, { method: 'PUT', headers: { Origin: origin, 'Content-Type': 'application/json' } }, res => {
        const chunks = []; res.on('data', c => chunks.push(c)); res.on('end', () => resolve({ status: res.statusCode, data: JSON.parse(Buffer.concat(chunks).toString('utf8')) }));
      });
      req.on('error', reject); req.write(payload.subarray(0, split)); setImmediate(() => req.end(payload.subarray(split)));
    });
    assert.equal(fragmented.status, 200); assert.equal(fragmented.data.tasks.find(t => t.id === task.id).title, '日本語の更新');
  } finally { await new Promise(r => server.close(r)); await rm(dir, { recursive: true, force: true }); }
});
