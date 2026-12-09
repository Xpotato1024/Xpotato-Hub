import assert from 'node:assert/strict';
import { generateKeyPairSync, sign, X509Certificate } from 'node:crypto';
import { createServer as createHttpServer, request as requestHttp } from 'node:http';
import { createServer as createHttpsServer, request as requestHttps } from 'node:https';
import { Server as NetServer } from 'node:net';
import test from 'node:test';
import { createOwnerPasskeyStore } from '../local-runner/owner-passkey-store.mjs';
import { openDatabase } from '../local-runner/sqlite.mjs';
import { createOwnerConsentSession } from './owner-consent-session.mjs';
import { createInstalledHubStartup } from './registered-review-lifecycle.mjs';
import { loadLocalReviewOptions } from './server.mjs';

const launch = { dataPath: 'synthetic-data', executable: 'synthetic-hub', port: 0 };
const origin = 'https://hub-owner.invalid';
const entry = '/management/owner-setup';

test('installed Hub skips the provider selector without valid registered review settings', async t => {
  const reviewEnv = Object.entries(process.env).filter(([key]) =>
    /^(?:HUB_LOCAL_REVIEW_REPOSITORY$|HUB_REVIEW_(?:INTAKE|CORRECTION|REGISTERED)_)/u.test(key));
  t.after(() => {
    delete process.env.HUB_LOCAL_REVIEW_REPOSITORY;
    delete process.env.HUB_REVIEW_REGISTERED_QUEUE_DB;
    for (const [key, value] of reviewEnv) process.env[key] = value;
  });
  for (const [key] of reviewEnv) delete process.env[key];

  const selectorAccess = t.mock.fn(() => assert.fail('Unexpected provider selector access'));
  const windowsOptions = new Proxy({}, { get: selectorAccess });
  const installedLaunch = new Proxy(launch, { get: selectorAccess });
  const loadOptions = () => loadLocalReviewOptions({ installedLaunch }, windowsOptions);
  const diagnostic = 'v1; runner-review=not-configured; owner-binding=unverified; provider-grants=unverified; observations=unavailable';

  assert.deepEqual(await loadOptions(), { providerStartupDiagnostic: diagnostic });

  process.env.HUB_LOCAL_REVIEW_REPOSITORY = 'fixture/review';
  const review = await loadOptions();
  assert.equal(review.reviewRepo, 'fixture/review');
  assert.equal(typeof review.reviewHandler, 'function');
  assert.equal(review.providerStartupDiagnostic, diagnostic);
  assert.equal(review.providerRegistration, undefined);

  process.env.HUB_REVIEW_REGISTERED_QUEUE_DB = 'synthetic-queue';
  await assert.rejects(loadOptions(), /登録 Runner 連携には/u);
  assert.equal(selectorAccess.mock.callCount(), 0);
});

function der(tag, ...parts) {
  const body = Buffer.concat(parts);
  const size = body.length;
  const length = size < 128 ? [size] : size < 256 ? [0x81, size] : [0x82, size >> 8, size & 0xff];
  return Buffer.concat([Buffer.from([tag, ...length]), body]);
}

// テストプロセス内だけで使う合成証明書。秘密鍵と証明書は保存しない。
function issueCertificate(commonName, serial, issuer) {
  const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const subject = der(0x30, der(0x31, der(0x30,
    Buffer.from('0603550403', 'hex'), der(0x0c, Buffer.from(commonName)))));
  const signatureAlgorithm = Buffer.from('300a06082a8648ce3d040302', 'hex');
  const validity = der(0x30, der(0x17, Buffer.from('200101000000Z')),
    der(0x17, Buffer.from('491231235959Z')));
  const extensions = issuer ? Buffer.alloc(0) :
    Buffer.from('a3133011300f0603551d130101ff040530030101ff', 'hex');
  const body = der(0x30,
    Buffer.from([0xa0, 3, 2, 1, 2, 2, 1, serial]),
    signatureAlgorithm, issuer?.subject ?? subject, validity, subject,
    publicKey.export({ type: 'spki', format: 'der' }), extensions,
  );
  const signature = sign('sha256', body, issuer?.privateKey ?? privateKey);
  const certificate = der(0x30, body, signatureAlgorithm, der(0x03, Buffer.from([0]), signature));
  return {
    subject,
    privateKey,
    credentials: {
      key: privateKey.export({ type: 'pkcs8', format: 'pem' }),
      cert: new X509Certificate(certificate).toString(),
    },
  };
}

const authority = issueCertificate('Owner Setup Test CA', 1);
const trustedClient = issueCertificate('Test Ingress', 2, authority).credentials;
const otherClient = issueCertificate('Other Test Ingress', 3, authority).credentials;
const untrustedAuthority = issueCertificate('Owner Setup Test CA', 4);
const untrustedClient = issueCertificate('Untrusted Test Ingress', 5, untrustedAuthority).credentials;
const ownerSetupTlsContext = {
  ...issueCertificate('hub-owner.invalid', 6, authority).credentials,
  ca: authority.credentials.cert,
  clientCertificateFingerprint256: new X509Certificate(trustedClient.cert).fingerprint256,
};

function get(server, path, client) {
  const request = client === undefined ? requestHttp : requestHttps;
  return new Promise((resolve, reject) => {
    const req = request({
      ...(client && { ca: authority.credentials.cert, servername: 'hub-owner.invalid', ...client }),
      agent: false,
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

function fixture(t, options = {}, withRunner = false) {
  const abort = new AbortController();
  let web;
  let runner;
  let runnerCloses = 0;
  const startup = createInstalledHubStartup(abort.signal, {
    ...(options.openVerifiedOwnerSetup && { ownerSetupTlsContext }),
    ...options,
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

function ownerSettings() {
  return {
    origin,
    browser: {
      exchange: () => assert.fail('Unexpected enrollment exchange'),
      finish: () => assert.fail('Unexpected enrollment finish'),
    },
  };
}

function postOwnerSetup(server, action, input, requestOrigin = origin) {
  const payload = JSON.stringify(input);
  return new Promise((resolve, reject) => {
    const req = requestHttps({
      ...trustedClient,
      ca: authority.credentials.cert,
      servername: 'hub-owner.invalid',
      agent: false,
      host: '127.0.0.1',
      port: server.address().port,
      path: `/api/local/owner-setup/${action}`,
      method: 'POST',
      headers: {
        Host: 'hub-owner.invalid',
        Origin: requestOrigin,
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(payload),
      },
    }, async response => {
      try {
        let body = '';
        response.setEncoding('utf8');
        for await (const chunk of response) body += chunk;
        resolve({ status: response.statusCode, body });
      } catch (error) {
        reject(error);
      }
    });
    req.on('error', reject);
    req.end(payload);
  });
}

function firstOwnerRegistrationFixture(t, onRegistration) {
  let db;
  const credential = { id: 'fixture-owner', publicKey: Uint8Array.of(3, 4), counter: 0 };
  const hub = fixture(t, {
    openVerifiedOwnerSetup(_launch, onCleanup, readStartupSession) {
      db = openDatabase(':memory:', `
        CREATE TABLE correction_queue_identity (
          singleton INTEGER PRIMARY KEY CHECK (singleton = 1), id TEXT NOT NULL
        ) STRICT;
        CREATE TABLE invitations (
          runner TEXT PRIMARY KEY, digest TEXT UNIQUE NOT NULL, expires INTEGER NOT NULL,
          expected_fingerprint TEXT
        ) STRICT;
        CREATE TABLE runners (
          runner TEXT PRIMARY KEY REFERENCES invitations(runner), fingerprint TEXT UNIQUE NOT NULL,
          cert_until INTEGER NOT NULL, state TEXT NOT NULL CHECK (state IN ('pending', 'active', 'revoked')),
          windows_provider_target TEXT
        ) STRICT;
        INSERT INTO correction_queue_identity VALUES (1, 'queue-1');
      `);
      onCleanup(() => db.close());
      const store = createOwnerPasskeyStore({ verifiedDb: db, queueId: 'queue-1' });
      const registration = store.createFirstOwnerRegistration({
        issuer: 'owner-fixture',
        origin,
        rpID: 'hub-owner.invalid',
        readVerifiedInstalledStartupSession: readStartupSession,
        async verifyRegistrationResponse({ response, expectedOrigin, expectedRPID, expectedChallenge }) {
          assert.equal(expectedOrigin, origin);
          assert.equal(expectedRPID, 'hub-owner.invalid');
          assert.equal(expectedChallenge(response.challenge), true);
          return {
            verified: true,
            registrationInfo: {
              credential,
              origin: response.origin,
              rpID: expectedRPID,
              userVerified: true,
              credentialType: 'public-key',
            },
          };
        },
      });
      onRegistration(registration, readStartupSession);
      return { origin, browser: registration.browser };
    },
  });
  return { hub, credential, get db() { return db; } };
}

test('authenticated owner setup registers the first owner with a single-use local consent secret', async t => {
  let authorize;
  const setup = firstOwnerRegistrationFixture(t, registration => {
    authorize = () => registration.authorize();
  });
  const { hub, credential } = setup;

  const { ownerSetupServer } = await hub.start();
  const consent = authorize();
  assert.ok(consent?.secret);
  const wrongOrigin = await postOwnerSetup(ownerSetupServer, 'exchange', { secret: consent.secret }, 'https://other.invalid');
  assert.ok(wrongOrigin.status >= 400);
  const exchange = await postOwnerSetup(ownerSetupServer, 'exchange', { secret: consent.secret });
  assert.equal(exchange.status, 200);
  const { challengeId, publicKey } = JSON.parse(exchange.body);
  assert.equal(publicKey.rp.id, 'hub-owner.invalid');
  assert.notEqual(publicKey.challenge, consent.secret);

  const finish = await postOwnerSetup(ownerSetupServer, 'finish', {
    challengeId,
    response: { id: credential.id, challenge: publicKey.challenge, origin },
  });
  assert.ok(finish.status >= 200 && finish.status < 300, `Finish returned HTTP ${finish.status}`);
  const stored = setup.db.prepare('SELECT credential_id, active FROM owner_passkey_credentials').all();
  assert.deepEqual(stored.map(row => [row.credential_id, row.active]), [[credential.id, 1]]);
  const replay = await postOwnerSetup(ownerSetupServer, 'exchange', { secret: consent.secret });
  assert.ok(replay.status >= 400);
});

test('only an accepted consent receipt issues a grant for one HTTPS owner setup exchange', async t => {
  const target = Object.freeze({ origin });
  const proofs = new WeakMap();
  let consentSession;
  let startupSession;
  let commit;
  let grant;
  const { hub } = firstOwnerRegistrationFixture(t, (registration, readStartupSession) => {
    startupSession = readStartupSession();
    commit = t.mock.fn(({ target: authorizedTarget, session }) => {
      if (authorizedTarget !== target || session !== readStartupSession()) return false;
      const issuedGrant = registration.authorize();
      if (!issuedGrant) return false;
      grant = issuedGrant;
      return true;
    });
    consentSession = createOwnerConsentSession({
      target,
      readVerifiedStartupSession: readStartupSession,
      verifyTransportProof: proof => proofs.get(proof),
      authorize: commit,
    });
  });

  const { ownerSetupServer } = await hub.start();
  const expiresAt = Date.now() + 30_000;
  const canceledReceipt = consentSession.issue(expiresAt);
  assert.ok(canceledReceipt);
  const claims = { ...canceledReceipt, target, session: startupSession };
  assert.equal(await consentSession.redeem({ ...claims, accepted: true }), false);
  assert.equal(commit.mock.callCount(), 0);
  assert.ok(consentSession.issue(expiresAt) === undefined);

  const cancellation = {};
  proofs.set(cancellation, { ...claims, accepted: false });
  assert.equal(await consentSession.redeem(cancellation), false);
  assert.equal(commit.mock.callCount(), 0);

  const receipt = consentSession.issue(expiresAt);
  assert.ok(receipt);
  const proof = {};
  proofs.set(proof, { ...receipt, target, session: startupSession, accepted: true });
  assert.equal(await consentSession.redeem(proof), true);
  assert.ok(grant?.secret);
  assert.equal(await consentSession.redeem(proof), false);
  assert.equal(commit.mock.callCount(), 1);

  const exchange = await postOwnerSetup(ownerSetupServer, 'exchange', { secret: grant.secret });
  assert.equal(exchange.status, 200);
  const replay = await postOwnerSetup(ownerSetupServer, 'exchange', { secret: grant.secret });
  assert.ok(replay.status >= 400);
});

test('installed startup leaves owner setup unbound by default', async t => {
  const hub = fixture(t);
  const running = await hub.start();
  assert.equal(running.ownerSetupServer, undefined);
  assert.equal(await get(running.server, entry), 404);
  assert.equal(await get(running.server, '/'), 200);
});

test('missing or malformed trusted TLS context leaves UI and Runner available', async t => {
  for (const context of [
    undefined,
    { ...ownerSetupTlsContext, ca: 'invalid certificate' },
    { ...ownerSetupTlsContext, clientCertificateFingerprint256: '' },
  ]) {
    const open = t.mock.fn(ownerSettings);
    const hub = fixture(t, {
      openVerifiedOwnerSetup: open,
      ownerSetupTlsContext: context,
    }, true);
    const running = await hub.start();
    assert.equal(open.mock.callCount(), 0);
    assert.equal(running.ownerSetupServer, undefined);
    assert.equal(running.enrollmentServer.listening, true);
    assert.equal(await get(running.server, entry), 404);
    assert.equal(await get(running.server, '/'), 200);
    await hub.stop();
  }
});

test('owner setup requires an authenticated TLS client with the exact certificate pin', async t => {
  const hub = fixture(t, { openVerifiedOwnerSetup: ownerSettings });
  const { ownerSetupServer } = await hub.start();
  const requests = t.mock.fn();
  ownerSetupServer.on('request', requests);
  await assert.rejects(get(ownerSetupServer, entry));
  await assert.rejects(get(ownerSetupServer, entry, {}));
  await assert.rejects(get(ownerSetupServer, entry, untrustedClient));
  assert.equal(requests.mock.callCount(), 0);
  assert.equal(await get(ownerSetupServer, entry, otherClient), 404);
  assert.equal(await get(ownerSetupServer, entry, trustedClient), 200);
});

test('each installed owner listener has its own stable startup session', async t => {
  const readers = [];
  for (let index = 0; index < 2; index += 1) {
    const hub = fixture(t, {
      openVerifiedOwnerSetup(launch, _onCleanup, readStartupSession) {
        readers.push(readStartupSession);
        assert.notEqual(readStartupSession().signal, launch.signal);
        return ownerSettings();
      },
    });
    const { ownerSetupServer } = await hub.start();
    assert.equal(await get(ownerSetupServer, entry, trustedClient), 200);
  }
  const [readFirst, readSecond] = readers;
  const first = readFirst();
  const second = readSecond();
  assert.equal(readFirst(), first);
  assert.equal(readSecond(), second);
  assert.equal(Object.isFrozen(first), true);
  assert.equal(Object.isFrozen(second), true);
  assert.notEqual(first.id, second.id);
  assert.notEqual(first.signal, second.signal);
});

test('owner shutdown invalidates the startup session before a paused verifier resumes', async t => {
  let readStartupSession;
  const hub = fixture(t, {
    openVerifiedOwnerSetup(_launch, _onCleanup, read) {
      readStartupSession = read;
      return ownerSettings();
    },
  });
  const { ownerSetupServer } = await hub.start();
  assert.equal(await get(ownerSetupServer, entry, trustedClient), 200);
  const { promise: paused, resolve: resume } = Promise.withResolvers();
  const verify = async () => {
    const before = readStartupSession();
    await paused;
    return !before.signal.aborted && readStartupSession() === before;
  };
  const pending = verify();
  const session = readStartupSession();
  try {
    const stopping = hub.stop();
    assert.equal(readStartupSession(), undefined);
    assert.equal(session.signal.aborted, true);
    await stopping;
    assert.equal(ownerSetupServer.listening, false);
  } finally {
    resume();
  }
  assert.equal(await pending, false);
});

test('private owner setup and Runner coexist with separate shutdown cleanup', async t => {
  let ownerCloses = 0;
  const hub = fixture(t, {
    openVerifiedOwnerSetup(_launch, onCleanup) {
      onCleanup(() => { ownerCloses += 1; });
      return ownerSettings();
    },
  }, true);
  const running = await hub.start();
  const { ownerSetupServer, enrollmentServer, server } = running;
  assert.equal(ownerSetupServer.address().address, '127.0.0.1');
  assert.equal(enrollmentServer.listening, true);
  assert.equal(await get(ownerSetupServer, entry, trustedClient), 200);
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
  let readStartupSession;
  const hub = fixture(t, {
    async openVerifiedOwnerSetup(_launch, onCleanup, read) {
      readStartupSession = read;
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
  const session = readStartupSession();
  hub.abort();
  assert.equal(readStartupSession(), undefined);
  assert.equal(session.signal.aborted, true);
  const running = await starting;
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
  assert.equal(running.enrollmentServer.listening, true);
  assert.equal(await get(running.server, entry), 404);
  assert.equal(await get(running.server, '/'), 200);
  await hub.stop();
  assert.equal(ownerCloses, 1);
  assert.equal(hub.runnerCloses, 1);
});
