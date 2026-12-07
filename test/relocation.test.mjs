import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const exec = promisify(execFile);
const local = new URL('../server.mjs', import.meta.url);
const tailnet = new URL('../tailnet-view.mjs', import.meta.url);
const localApp = new URL('../apps/local-hub/server.mjs', import.meta.url);
const tailnetApp = new URL('../apps/local-hub/tailnet-view.mjs', import.meta.url);
const store = new URL('../apps/local-hub/storage/store.mjs', import.meta.url);
const projectIndex = new URL('../project-overview/index.html', import.meta.url);

// Run from an isolated fixture directory so no test uses the personal runtime.
test('再配置後も別の作業ディレクトリから起動・import できる', async t => {
  const cwd = await mkdtemp(join(tmpdir(), 'xpotato-hub-relocation-'));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const run = (args, env = process.env) => exec(process.execPath, args, { cwd, env, timeout: 10000 });

  await t.test('互換入口と実装を import しても待ち受けを開始しない', async () => {
    const result = await run(['--input-type=module', '-e', `
      import assert from 'node:assert/strict';
      import { Server } from 'node:net';
      Server.prototype.listen = () => assert.fail('import must not listen');
      const [local, tailnet, localApp, tailnetApp] = await Promise.all(process.argv.slice(1).map(url => import(url)));
      assert.equal(local.createServer, localApp.createServer);
      assert.equal(local.startServer, localApp.startServer);
      assert.equal(tailnet.createView, tailnetApp.createView);
      assert.equal(tailnet.tailnetIPv4, tailnetApp.tailnetIPv4);
      assert.equal(tailnet.validateViewConfig, tailnetApp.validateViewConfig);
      assert.equal(tailnet.viewRejection, tailnetApp.viewRejection);
      assert.equal(tailnet.startView, tailnetApp.startView);
      assert.equal(typeof local.startServer, 'function');
      assert.equal(typeof tailnet.startView, 'function');
    `, '--', local.href, tailnet.href, localApp.href, tailnetApp.href], { ...process.env, PORT: 'invalid' });
    assert.equal(result.stdout, '');
    assert.equal(result.stderr, '');
  });

  await t.test('互換 CLI は従来の引数を検証し、閲覧設定を呼び出し元から解決する', async () => {
    await assert.rejects(run([fileURLToPath(local)], { ...process.env, PORT: 'invalid' }), { code: 1, stderr: /PORTは1024〜65535/ });
    await writeFile(join(cwd, 'view.json'), '{}\n');
    await assert.rejects(run([fileURLToPath(tailnet), 'view.json']), { code: 1, stderr: /承認後のみ/ });
    await assert.rejects(run([fileURLToPath(tailnet), 'view.json', '--approved-direct-readonly']), { code: 1, stderr: /既存Tailscale IPv4だけを指定してください/ });
  });

  await t.test('ローカル入口はリポジトリの静的ファイルと指定されたタスク fixture を読む', async () => {
    const fixture = join(cwd, 'tasks.json');
    await writeFile(fixture, '{"fixture":\n');
    await run(['--input-type=module', '-e', `
      import assert from 'node:assert/strict';
      import { once } from 'node:events';
      import { readFile } from 'node:fs/promises';
      const [entry, store, index, fixture] = process.argv.slice(1);
      const { createServer } = await import(entry);
      const { loadData } = await import(store);
      let fixtureError;
      await assert.rejects(loadData(fixture), error => { fixtureError = error; return true; });
      const server = createServer(fixture);
      server.listen(0, '127.0.0.1');
      await once(server, 'listening');
      try {
        const base = 'http://127.0.0.1:' + server.address().port;
        const page = await fetch(base);
        assert.equal(page.status, 200);
        assert.equal(await page.text(), await readFile(new URL(index), 'utf8'));
        const tasks = await fetch(base + '/api/tasks');
        assert.equal(tasks.status, fixtureError.status || 400);
        assert.deepEqual(await tasks.json(), { error: fixtureError.message });
      } finally {
        await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
      }
    `, '--', local.href, store.href, projectIndex.href, fixture]);
  });
});
