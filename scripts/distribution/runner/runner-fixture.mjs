import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { X509Certificate } from 'node:crypto';
import { once } from 'node:events';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { sumBrief } from '../../../apps/local-runner/protocol.mjs';
import { openHub } from '../../../apps/local-runner/storage.mjs';
import { createRunnerServer } from '../../../apps/local-runner/transport.mjs';

export const arithmeticBrief = sumBrief('17, 25');
export const fixtureEnvironment = dir => ({ SystemRoot: process.env.SystemRoot, PATH: '', TEMP: dir, TMP: dir });

export function certificate(openssl, env) {
  const pem = execFileSync(openssl, ['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:P-256',
    '-noenc', '-days', '1', '-subj', '/CN=runner-sea-fixture',
    '-addext', 'subjectAltName=IP:127.0.0.1', '-keyout', '-', '-out', '-'],
  { env, encoding: 'utf8', timeout: 15000, stdio: ['ignore', 'pipe', 'pipe'] });
  return {
    key: pem.match(/-----BEGIN PRIVATE KEY-----[\s\S]+?-----END PRIVATE KEY-----/u)[0],
    cert: pem.match(/-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----/u)[0],
  };
}

function buildWorkerStub(dir, env, workerName) {
  const stub = join(dir, workerName);
  const main = join(dir, 'codex-fixture.cjs');
  const config = join(dir, 'codex-fixture.json');
  writeFileSync(main, `const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
assert.equal(process.env.PATH ?? '', '');
assert.equal(process.argv[2], '-a');
assert.deepEqual(process.argv.slice(-2), ['--json', '-']);
assert.ok(readFileSync(0, 'utf8').endsWith(${JSON.stringify(`\n${arithmeticBrief}\n`)}));
console.log(JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: '42' } }));
`);
  writeFileSync(config, JSON.stringify({ main, output: stub, execArgvExtension: 'none' }));
  execFileSync(process.execPath, ['--build-sea', config], { cwd: dir, env, timeout: 30000, stdio: 'inherit' });
  return stub;
}

export async function withRunnerFixture(dir, openssl, { gitPreflight, workerName = 'codex-fixture.exe' }, use) {
  const env = fixtureEnvironment(dir);
  const tls = certificate(openssl, env);
  const client = certificate(openssl, env);
  const fixtureFile = (name, data) => {
    const path = join(dir, name);
    writeFileSync(path, data, { flag: 'wx' });
    return path;
  };
  const caFile = fixtureFile('ca.pem', tls.cert);
  const certFile = fixtureFile('runner.pem', client.cert);
  const keyFile = fixtureFile('runner-key.pem', client.key);
  const [codexHome, workspaceRoot, stateDir] = ['codex-home', 'workspace', 'runner-state'].map(name => {
    const path = join(dir, name);
    mkdirSync(path);
    return path;
  });
  const executable = buildWorkerStub(dir, env, workerName);
  const hub = openHub(join(dir, 'hub.sqlite'));
  let server;
  try {
    server = createRunnerServer(hub, tls);
    await once(server.listen(0, '127.0.0.1'), 'listening');
    const configPath = fixtureFile('runner.json', JSON.stringify({
      url: `https://127.0.0.1:${server.address().port}`, caFile, certFile, keyFile,
      executable, codexHome, workspaceRoot, stateDir, gitPreflight,
    }));
    const runnerId = 'sea-fixture';
    const fingerprint = new X509Certificate(client.cert).fingerprint256;
    const register = async invoke => {
      assert.equal((await invoke('join', hub.invite(runnerId).token)).state, 'pending');
      hub.approve(runnerId, fingerprint);
      if (gitPreflight) hub.approveGit(runnerId, fingerprint, 'fixture');
    };
    await use({ hub, configPath, executable, workspaceRoot, runnerId, register, env });
  } finally {
    try {
      if (server?.listening) await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    } finally {
      hub.close();
    }
  }
}
