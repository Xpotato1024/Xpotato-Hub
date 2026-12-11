import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { createOwnerCredentialCounter } from './owner-credential-counter.mjs';
import { createOwnerCredentialReader } from './owner-credential-reader.mjs';
import { createOwnerSession } from './owner-session.mjs';

const origin = 'https://owner.example.test';
const rpID = 'example.test';
const credentialId = 'fake-owner-id';
const scope = { issuer: 'test-owner', origin, rpID, credentialId };
const browser = {};
const context = {};
const otherContext = {};

const { publicKey, privateKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
const { x, y } = publicKey.export({ format: 'jwk' });
const coseKey = Buffer.concat([
  Buffer.from('a5010203262001215820', 'hex'), Buffer.from(x, 'base64url'),
  Buffer.from('225820', 'hex'), Buffer.from(y, 'base64url'),
]);

function fixture(overrides = {}) {
  let elapsed = 1_000.5;
  let wallTime = 1_000;
  let counter = 1;
  let current = true;
  const calls = [];
  const api = createOwnerSession({
    ...scope,
    monotonicClock: () => elapsed,
    wallClock: () => wallTime,
    verifyIngress: value => value === context ? { origin, browser } :
      value === otherContext ? { origin, browser: otherContext } : undefined,
    readOwnerCredential(selected) {
      assert.deepEqual(selected, scope);
      return current ? { id: credentialId, version: 'v1', publicKey: coseKey, counter } : undefined;
    },
    updateOwnerCounter(update) {
      assert.deepEqual(update.scope, scope);
      if (!current || update.credentialVersion !== 'v1' || update.counter !== counter) return false;
      calls.push(update);
      counter = update.newCounter;
      return true;
    },
    ...overrides,
  });
  return {
    api, calls,
    advance: ms => { elapsed += ms; },
    moveWall: ms => { wallTime += ms; },
    revoke: () => { current = false; },
  };
}

function signedAssertion(begun, { challenge = begun.options.challenge, flags = 0x05 } = {}) {
  const clientData = Buffer.from(JSON.stringify({ type: 'webauthn.get', challenge, origin }));
  const authenticatorData = Buffer.concat([
    createHash('sha256').update(rpID).digest(), Buffer.alloc(5),
  ]);
  authenticatorData[32] = flags;
  authenticatorData.writeUInt32BE(2, 33);
  const signed = Buffer.concat([authenticatorData, createHash('sha256').update(clientData).digest()]);
  return {
    browserBinding: begun.browserBinding,
    response: {
      id: credentialId, rawId: credentialId, type: 'public-key', clientExtensionResults: {},
      response: {
        clientDataJSON: clientData.toString('base64url'),
        authenticatorData: authenticatorData.toString('base64url'),
        signature: sign('sha256', signed, privateKey).toString('base64url'),
      },
    },
  };
}

test('opens and logs out a read-only owner session with a signed passkey assertion', async t => {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  db.exec(`
    CREATE TABLE owner_passkey_credentials (
      issuer TEXT NOT NULL, origin TEXT NOT NULL, rp_id TEXT NOT NULL, credential_id TEXT NOT NULL,
      version TEXT NOT NULL, public_key BLOB NOT NULL, counter INTEGER NOT NULL, active INTEGER NOT NULL,
      PRIMARY KEY (issuer, origin, rp_id, credential_id)
    ) STRICT;
  `);
  db.prepare('INSERT INTO owner_passkey_credentials VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
    .run(scope.issuer, origin, rpID, credentialId, 'v1', coseKey, 1, 1);
  const readOwnerCredential = createOwnerCredentialReader(db);
  const updateOwnerCounter = createOwnerCredentialCounter(db);
  const ingress = new Map([[context, { origin, browser }], [otherContext, { origin, browser: {} }]]);
  const api = createOwnerSession({
    ...scope, wallClock: () => 1_000, readOwnerCredential, updateOwnerCounter,
    verifyIngress: value => ingress.get(value),
  });

  for (const [wrongChallenge, flags] of [[true, 0x05], [false, 0x01]]) {
    const begun = api.begin(context);
    const challenge = wrongChallenge ? 'd3JvbmctY2hhbGxlbmdl' : begun.options.challenge;
    assert.equal(await api.finish(context, signedAssertion(begun, { challenge, flags })), undefined);
    assert.equal(readOwnerCredential(scope).counter, 1);
  }

  const begun = api.begin(context);
  const session = await api.finish(context, signedAssertion(begun));
  assert.match(session, /^[A-Za-z0-9_-]{43}$/u);
  assert.deepEqual(api.read(context, session), { scope: 'owner.self.read', expiresAt: 601_000 });
  assert.equal(api.read(otherContext, session), undefined);
  assert.equal(readOwnerCredential(scope).counter, 2);
  assert.equal(updateOwnerCounter({ scope, credentialVersion: 'v1', counter: 1, newCounter: 3 }), false);
  assert.equal(readOwnerCredential(scope).counter, 2);
  api.logout(context);
  assert.equal(api.read(context, session), undefined);
});

test('requires exact HTTPS scope, verified ingress and a synchronous writer', () => {
  assert.throws(() => fixture({ origin: 'http://owner.example.test' }), TypeError);
  assert.throws(() => fixture({ verifyIngress: undefined }), TypeError);
  assert.throws(() => fixture({ updateOwnerCounter: undefined }), TypeError);
  assert.throws(() => fixture({ updateOwnerCounter: async () => true }), TypeError);
  assert.throws(() => fixture({ verifyAuthenticationResponse: () => true }), TypeError);
});

test('binds one verified read-only session to the browser and spends the assertion', async () => {
  const { api, calls, advance, moveWall } = fixture();
  assert.equal(api.begin({}), undefined);
  const begun = api.begin(context);
  const request = signedAssertion(begun);
  assert.match(begun.options.challenge, /^[A-Za-z0-9_-]{43}$/u);
  assert.match(begun.browserBinding, /^[A-Za-z0-9_-]{43}$/u);
  assert.equal(await api.finish(context, { ...request, issuer: 'other' }), undefined);
  assert.equal(await api.finish(otherContext, request), undefined);
  const session = await api.finish(context, request);
  assert.match(session, /^[A-Za-z0-9_-]{43}$/u);
  assert.deepEqual(api.read(context, session), { scope: 'owner.self.read', expiresAt: 601_000 });
  assert.equal(api.read(otherContext, session), undefined);
  assert.deepEqual(calls, [{ scope, credentialVersion: 'v1', counter: 1, newCounter: 2 }]);
  assert.equal(await api.finish(context, request), undefined);
  advance(599_999);
  moveWall(-900);
  assert.deepEqual(api.read(context, session), { scope: 'owner.self.read', expiresAt: 601_000 });
  advance(1);
  assert.equal(api.read(context, session), undefined);
});

test('expires a challenge at 120 seconds of elapsed time when the wall clock moves backwards', async () => {
  const { api, calls, advance, moveWall } = fixture();
  const expired = signedAssertion(api.begin(context));
  moveWall(-900);
  advance(120_000);
  assert.equal(await api.finish(context, expired), undefined);
  assert.deepEqual(calls, []);
});

test('rejects a session when the selected credential is revoked', async () => {
  const { api, revoke } = fixture();
  const session = await api.finish(context, signedAssertion(api.begin(context)));
  assert.match(session, /^[A-Za-z0-9_-]{43}$/u);
  revoke();
  assert.equal(api.read(context, session), undefined);
});

for (const action of ['logout', 'stop']) {
  test(`${action} prevents an in-flight assertion from issuing a session`, async () => {
    const { api, calls } = fixture();
    const request = signedAssertion(api.begin(context));
    const finishing = api.finish(context, request);
    const duplicate = api.finish(context, request);
    assert.equal(api.begin(context), undefined);
    api[action](context);
    assert.equal(await finishing, undefined);
    assert.equal(await duplicate, undefined);
    assert.deepEqual(calls, []);
    assert.equal(await api.finish(context, request), undefined);
  });
}

for (const [failure, fail] of [
  ['returns false', () => false],
  ['throws synchronously', () => { throw new Error('write failed'); }],
  ['returns a rejected promise', () => Promise.reject(new Error('write failed'))],
]) {
  test(`spends a verified assertion when the counter writer ${failure}`, async () => {
    let calls = 0;
    const { api } = fixture({
      updateOwnerCounter() {
        calls += 1;
        return calls === 1 ? fail() : true;
      },
    });
    const request = signedAssertion(api.begin(context));
    assert.equal(await api.finish(context, request), undefined);
    assert.equal(await api.finish(context, request), undefined);
    assert.equal(calls, 1);
  });
}

test('trusted configuration status is coarse and only read after verified owner authentication', async () => {
  let reads=0, state='independent-pin-absent';
  const {api,revoke}=fixture({readVerifiedSetupConfiguration(){reads++;if(state instanceof Error)throw state;return state;}});
  assert.equal(api.read(context,'x'.repeat(43)),undefined);
  const session=await api.finish(context,signedAssertion(api.begin(context)));
  assert.equal(api.read(otherContext,session),undefined);
  assert.equal(reads,0);
  assert.deepEqual(api.read(context,session).ownerBootstrapSetup,{state:'independent-pin-absent',canAuthorizeWrite:false});
  state='configured';
  assert.deepEqual(api.read(context,session).ownerBootstrapSetup,{state:'configured',canAuthorizeWrite:false});
  for(const invalid of [{credentialId:'internal'},new Error('internal'),Promise.reject(Error('internal'))]){
    state=invalid;
    assert.deepEqual(api.read(context,session).ownerBootstrapSetup,{state:'adapter-unavailable',canAuthorizeWrite:false});
  }
  revoke();
  assert.equal(api.read(context,session),undefined);
  assert.equal(reads,5);
});

test('setup callback cannot expose a result after crossing owner session expiry', async () => {
  let advance;
  const f=fixture({readVerifiedSetupConfiguration(){advance(600_000);return 'configured';}});
  advance=f.advance;
  const session=await f.api.finish(context,signedAssertion(f.api.begin(context)));
  assert.equal(f.api.read(context,session),undefined);
});

test('explicit protected host composition exposes only signed owner self read over its fixture HTTP handler', async t=>{
  const {createProtectedOwnerServices}=await import('./protected-owner-services.mjs');
  const {createServer}=await import('node:http');
  const {once}=await import('node:events');
  assert.throws(()=>createProtectedOwnerServices(), /Verified owner request resolver required/u);
  let verifiedSession, matches=true;
  const services=createProtectedOwnerServices({
    sessionConfiguration:{...scope,wallClock:()=>1000,monotonicClock:()=>1000,
      verifyIngress: value=>value===context?{origin,browser}:undefined,
      readOwnerCredential:()=>({id:credentialId,version:'v1',publicKey:coseKey,counter:1}),
      readVerifiedSetupConfiguration:()=> 'configured',updateOwnerCounter:()=>true},
    resolveOwnerRequest: req=>matches&&req.headers['x-fixture-owner'] === 'verified'
      ? {origin,context,sessionId:verifiedSession}:undefined,
  });
  t.after(()=>services.stopOwnerSessions());
  const server=createServer((req,res)=>{
    if(req.url==='/fixture-only/owner-self')return services.ownerSelf(req,res);
    res.writeHead(404).end();
  });
  t.after(()=>new Promise(resolve=>server.close(resolve)));
  await once(server.listen(0,'127.0.0.1'),'listening');
  const base='http://127.0.0.1:'+server.address().port+'/fixture-only/owner-self';
  assert.equal((await fetch(base,{headers:{'x-fixture-owner':'verified'}})).status,403);
  verifiedSession=await services.finishOwnerSession(context,signedAssertion(services.beginOwnerSession(context)));
  assert.equal((await fetch(base)).status,403);
  assert.equal((await fetch(base,{method:'POST',headers:{'x-fixture-owner':'verified'}})).status,405);
  assert.equal((await fetch(base,{headers:{'x-fixture-owner':'verified',origin:'https://other.example.test'}})).status,403);
  const ok=await fetch(base,{headers:{'x-fixture-owner':'verified'}});
  assert.equal(ok.status,200);
  assert.equal(ok.headers.get('cache-control'),'no-store');
  assert.deepEqual(await ok.json(),{scope:'owner.self.read',expiresAt:601000,
    ownerBootstrapSetup:{state:'configured',canAuthorizeWrite:false}});
  matches=false;
  assert.equal((await fetch(base,{headers:{'x-fixture-owner':'verified'}})).status,403);
  assert.equal(services.issueBootstrap({}),undefined);
  assert.equal(services.consumeBootstrap({},scope,()=>true),false);
});
