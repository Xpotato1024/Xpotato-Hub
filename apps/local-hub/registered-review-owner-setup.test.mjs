import assert from 'node:assert/strict';
import { createServer as createHttpServer, request } from 'node:http';
import { createServer as createHttpsServer } from 'node:https';
import { Server as NetServer } from 'node:net';
import test from 'node:test';
import { createInstalledHubStartup } from './registered-review-lifecycle.mjs';

const launch = { dataPath: 'synthetic-data', executable: 'synthetic-hub', port: 0 };
const origin = 'https://hub-owner.invalid';
const entry = '/management/owner-setup';

function get(server, path) {
  return new Promise((resolve, reject) => {
    const req = request({
      host: '127.0.0.1',
      port: server.address().port,
      path,
      headers: { Host: 'hub-owner.invalid', 'X-Forwarded-Proto': 'https' },
    }, response => {
      response.resume();
      response.on('end', () => resolve(response.statusCode));
    });
    req.on('error', reject);
    req.end();
  });
}

function fixture(t, { openVerifiedOwnerSetup } = {}, withRunner = false) {
  const abort = new AbortController();
  let web;
  let runner;
  let runnerCloses = 0;
  const startup = createInstalledHubStartup(abort.signal, {
    openVerifiedOwnerSetup,
    createWebServer() {
      web = createHttpServer((req, res) => {
        res.writeHead(req.url === '/' ? 200 : 404);
        res.end();
      });
      return web;
    },
  });
  t.after(() => startup.stop());
  const settings = { registration: null, webOptions: {} };
  if (withRunner) {
    settings.enrollment = {
      port: 0,
      open() {
        return {
          createListener({ enrollmentOnly }) {
            assert.equal(enrollmentOnly, true);
            runner = createHttpsServer();
            return runner;
          },
          close() { runnerCloses += 1; },
        };
      },
    };
  }
  return {
    start: () => startup.start(launch, settings),
    abort: () => abort.abort(),
    get web() { return web; },
    get runner() { return runner; },
    get runnerCloses() { return runnerCloses; },
    stop: () => startup.stop(),
  };
}

function ownerSettings(verifyPrivateIngress = () => false) {
  return {
    origin,
    verifyPrivateIngress,
    browser: {
      exchange: () => assert.fail('Unexpected enrollment exchange'),
      finish: () => assert.fail('Unexpected enrollment finish'),
    },
  };
}

test('installed startup leaves owner setup unbound by default', async t => {
  const hub = fixture(t);
  const running = await hub.start();
  assert.equal(running.ownerSetupServer, undefined);
  assert.equal(await get(running.server, entry), 404);
  assert.equal(await get(running.server, '/'), 200);
});

test('private owner setup and Runner coexist with separate shutdown cleanup', async t => {
  const verified = new WeakSet();
  let ownerCloses = 0;
  const hub = fixture(t, {
    openVerifiedOwnerSetup(_launch, onCleanup) {
      onCleanup(() => { ownerCloses += 1; });
      return ownerSettings(req => verified.has(req));
    },
  }, true);
  const running = await hub.start();
  const { ownerSetupServer, enrollmentServer, server } = running;
  assert.equal(ownerSetupServer.address().address, '127.0.0.1');
  assert.equal(enrollmentServer.listening, true);
  assert.equal(await get(ownerSetupServer, entry), 404);
  ownerSetupServer.prependOnceListener('request', req => verified.add(req));
  assert.equal(await get(ownerSetupServer, entry), 200);
  assert.equal(await get(server, entry), 404);
  await hub.stop();
  await running.lifetime;
  await hub.stop();
  assert.equal(ownerSetupServer.listening, false);
  assert.equal(enrollmentServer.listening, false);
  assert.equal(server.listening, false);
  assert.equal(ownerCloses, 1);
  assert.equal(hub.runnerCloses, 1);
});

test('closing the private listener leaves the ordinary startup lifetime pending', async t => {
  const hub = fixture(t, {
    openVerifiedOwnerSetup() {
      return ownerSettings();
    },
  });
  const running = await hub.start();
  await new Promise(resolve => running.ownerSetupServer.close(resolve));
  const state = await Promise.race([
    running.lifetime.then(() => 'closed'),
    new Promise(resolve => setImmediate(() => resolve('open'))),
  ]);
  assert.equal(state, 'open');
  assert.equal(await get(running.server, '/'), 200);
  await hub.stop();
});

test('非公開の所有者設定は余分な port 指定を無視し、UI と Runner とは別のポートで待ち受ける', async t => {
  let ownerCloses = 0;
  const hub = fixture(t, {
    openVerifiedOwnerSetup(_launch, onCleanup) {
      onCleanup(() => { ownerCloses += 1; });
      return { ...ownerSettings(), port: hub.web.address().port };
    },
  }, true);
  const running = await hub.start();
  const { ownerSetupServer, enrollmentServer, server } = running;
  assert.equal(new Set([ownerSetupServer, enrollmentServer, server].map(listener => listener.address().port)).size, 3);
  assert.equal(ownerCloses, 0);
  assert.equal(hub.runnerCloses, 0);
  assert.equal(await get(server, entry), 404);
  assert.equal(await get(server, '/'), 200);
  await hub.stop();
  assert.equal(ownerCloses, 1);
  assert.equal(hub.runnerCloses, 1);
});

test('アダプターの応答前に中止すると所有者設定は待ち受けず、UI と取得済みリソースは一度だけ閉じる', async t => {
  let markOpened;
  const opened = new Promise(resolve => {
    markOpened = resolve;
  });
  let ownerCloses = 0;
  let webCloses = 0;
  const hub = fixture(t, {
    async openVerifiedOwnerSetup(_launch, onCleanup) {
      onCleanup(() => { ownerCloses += 1; });
      markOpened();
      await new Promise(resolve => setImmediate(resolve));
      return ownerSettings();
    },
  }, true);
  const starting = hub.start();
  await Promise.race([
    opened,
    starting.then(() => assert.fail('アダプターを開く前に起動が完了した')),
  ]);
  assert.equal(hub.web.listening, true);
  hub.web.on('close', () => { webCloses += 1; });
  const listen = t.mock.method(NetServer.prototype, 'listen', () => {
    assert.fail('中止後に待ち受けを開始しようとした');
  });
  hub.abort();
  const stopping = hub.stop();
  const [running] = await Promise.all([starting, stopping]);
  await hub.stop();

  assert.equal(running, undefined);
  assert.equal(listen.mock.callCount(), 0);
  assert.equal(hub.web.listening, false);
  assert.equal(webCloses, 1);
  assert.equal(ownerCloses, 1);
  assert.equal(hub.runnerCloses, 1);
});

test('an owner adapter that throws releases its partial acquisitions', async t => {
  let ownerCloses = 0;
  const hub = fixture(t, {
    openVerifiedOwnerSetup(_launch, onCleanup) {
      onCleanup(() => { ownerCloses += 1; });
      throw new Error('synthetic failure after acquiring owner resources');
    },
  }, true);
  const running = await hub.start();
  assert.equal(running.ownerSetupServer, undefined);
  assert.equal(ownerCloses, 1);
  assert.equal(await get(running.server, '/'), 200);
  await hub.stop();
  assert.equal(ownerCloses, 1);
  assert.equal(hub.runnerCloses, 1);
});
