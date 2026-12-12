import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { X509Certificate } from 'node:crypto';
import { existsSync } from 'node:fs';
import { Agent, createServer } from 'node:https';
import { Duplex } from 'node:stream';
import test from 'node:test';
import { PREFIX } from './protocol.mjs';
import { runnerRequest } from './transport.mjs';

const gitOpenSsl = 'C:\\Program Files\\Git\\mingw64\\bin\\openssl.exe';
const openssl = process.env.HUB_PILOT_OPENSSL || (existsSync(gitOpenSsl) ? gitOpenSsl : 'openssl');
const opensslAvailable = spawnSync(openssl, ['version'], { stdio: 'ignore' }).status === 0;

function certificate() {
  const proc = spawnSync(openssl, ['req', '-x509', '-newkey', 'ec',
    '-pkeyopt', 'ec_paramgen_curve:P-256', '-noenc', '-days', '1',
    '-subj', '/CN=runner-tls-fixture', '-addext', 'subjectAltName=IP:127.0.0.1',
    '-keyout', '-', '-out', '-'], { encoding: 'utf8' });
  assert.equal(proc.status, 0, proc.error?.message ?? proc.stderr);
  return {
    key: proc.stdout.match(/-----BEGIN PRIVATE KEY-----[\s\S]+?-----END PRIVATE KEY-----/u)[0],
    cert: proc.stdout.match(/-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----/u)[0],
  };
}

function memoryConnection(server) {
  const side = () => new Duplex({
    read() {},
    write(chunk, encoding, callback) { this.peer.push(chunk); callback(); },
    final(callback) { this.peer.push(null); callback(); },
    destroy(error, callback) { this.peer.push(null); callback(error); },
  });
  const client = side();
  const peer = side();
  client.peer = peer;
  peer.peer = client;
  server.emit('connection', peer);
  return client;
}

test('Runner polling reuses only the TLS context for the current origin and credentials', {
  skip: !opensslAvailable && 'OpenSSL is required for in-memory TLS certificates',
}, async (t) => {
  const originalServer = certificate();
  const rotatedServer = certificate();
  const originalClient = certificate();
  const rotatedClient = certificate();
  const clientCAs = [originalClient.cert, rotatedClient.cert];
  const sockets = [];
  const fingerprints = [];
  const server = createServer({
    ...originalServer, ca: clientCAs, requestCert: true, rejectUnauthorized: true,
  }, ({ socket, url }, res) => {
    assert.equal(url, PREFIX + 'claim');
    assert.equal(socket.authorized, true);
    assert.equal(socket.isSessionReused(), false);
    assert.equal(socket.getProtocol(), 'TLSv1.3');
    sockets.push(socket);
    fingerprints.push(socket.getPeerX509Certificate().fingerprint256);
    res.end('null');
  });
  const contexts = [];
  const agents = [];
  const createConnection = Agent.prototype.createConnection;
  t.mock.method(Agent.prototype, 'createConnection', function (options) {
    contexts.push(options.secureContext);
    agents.push(this);
    return createConnection.call(this, { ...options, socket: memoryConnection(server) });
  });

  const config = {
    url: new URL('https://127.0.0.1:48443'),
    ca: Buffer.from(originalServer.cert), cert: Buffer.from(originalClient.cert), key: Buffer.from(originalClient.key),
  };
  const claim = () => runnerRequest(config, 'claim');
  assert.equal(await claim(), null);
  assert.equal(await claim(), null);
  assert.ok(contexts[0]);
  assert.equal(contexts[1], contexts[0]);
  assert.notEqual(agents[1], agents[0]);
  assert.notEqual(sockets[1], sockets[0]);

  assert.equal(await runnerRequest({ ...config }, 'claim'), null);
  assert.notEqual(contexts.at(-1), contexts[0]);

  config.url.port = '48444';
  assert.equal(await claim(), null);
  const portContext = contexts.at(-1);
  assert.notEqual(portContext, contexts[0]);
  config.url.hostname = '127.0.0.2';
  await assert.rejects(claim(), { code: 'ERR_TLS_CERT_ALTNAME_INVALID' });
  assert.notEqual(contexts.at(-1), portContext);
  config.url.hostname = '127.0.0.1';
  assert.equal(await claim(), null);
  const currentContext = contexts.at(-1);
  assert.notEqual(currentContext, portContext);

  server.setSecureContext({ ...rotatedServer, ca: clientCAs });
  await assert.rejects(claim(), { code: 'DEPTH_ZERO_SELF_SIGNED_CERT' });
  assert.equal(contexts.at(-1), currentContext);
  config.ca = Buffer.from(rotatedServer.cert);
  assert.equal(await claim(), null);
  const rotatedCaContext = contexts.at(-1);
  assert.notEqual(rotatedCaContext, currentContext);

  // A changed key must fail before a socket is created, even when the Buffer is unchanged.
  const byte = config.key[0];
  const connections = contexts.length;
  config.key[0] = 0;
  await assert.rejects(claim());
  assert.equal(contexts.length, connections);
  config.key[0] = byte;
  assert.equal(await claim(), null);
  assert.notEqual(contexts.at(-1), rotatedCaContext);

  config.cert = Buffer.from(rotatedClient.cert);
  await assert.rejects(claim(), { code: 'ERR_OSSL_X509_KEY_VALUES_MISMATCH' });
  config.key = Buffer.from(rotatedClient.key);
  assert.equal(await claim(), null);
  assert.equal(fingerprints[0], new X509Certificate(originalClient.cert).fingerprint256);
  assert.equal(fingerprints.at(-1), new X509Certificate(rotatedClient.cert).fingerprint256);
  assert.equal(new Set(sockets).size, sockets.length);

  const customAgent = new Agent({ maxCachedSessions: 0 });
  t.after(() => customAgent.destroy());
  assert.equal(await runnerRequest(config, 'claim', {}, customAgent), null);
  assert.equal(agents.at(-1), customAgent);
  assert.equal(contexts.at(-1), undefined);
});
