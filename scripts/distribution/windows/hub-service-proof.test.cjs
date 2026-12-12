'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { createHubServiceProof, verifierPath, parseDigest, isVerifiedResult } = require('./hub-service-proof.cjs');

const install = 'C:\\Program Files\\Xpotato\\hub';
const image = `${install}\\xpotato-hub.exe`;

test('uses the fixed verifier in the independently pinned installation directory', () => {
  assert.equal(verifierPath(image), `${install}\\VerifyHubService.exe`);
});

test('rejects malformed roots, path aliases and alternate executable names', () => {
  for (const path of [undefined, image.toUpperCase(), `${install}\\node.exe`,
    'D:\\Program Files\\Xpotato\\hub\\xpotato-hub.exe',
    'C:Program Files\\Xpotato\\hub\\xpotato-hub.exe',
    'C:\\Program Files\\Xpotato\\hub\\..\\hub\\xpotato-hub.exe',
    '\\\\?\\' + image, '\\\\host\\share\\Xpotato\\hub\\xpotato-hub.exe',
    image.replaceAll('\\', '/'), image + ':stream']) {
    assert.equal(verifierPath(path), undefined);
  }
});

test('accepts only one SHA-256 hex digest with an optional final newline', () => {
  const digest = 'aB'.repeat(32);
  for (const ending of ['', '\n', '\r\n']) {
    assert.equal(parseDigest(digest + ending), digest.toLowerCase());
  }
  for (const asset of [undefined, '', digest.slice(1), ` ${digest}`, `${digest}\n\n`,
    `${digest}\n\0`, `${digest}  VerifyHubService.exe`, 'g'.repeat(64), Buffer.from(digest)]) {
    assert.equal(parseDigest(asset), undefined);
  }
});

test('requires exact successful verifier output and rejects denial or process failure', () => {
  const result = { status: 0, signal: null, stdout: Buffer.from('verified'), stderr: Buffer.alloc(0) };
  assert.equal(isVerifiedResult(result), true);
  for (const failure of [
    { status: 1, stdout: Buffer.from('denied') }, { status: 1 }, { signal: 'SIGTERM' },
    { error: new Error('timeout') }, { stdout: Buffer.from('verified\n') },
    { stdout: Buffer.from('VERIFIED') }, { stdout: null }, { stderr: Buffer.from('warning') },
  ]) {
    assert.equal(isVerifiedResult({ ...result, ...failure }), false);
  }
});

test('ordinary Node cannot create product proof', () => {
  assert.equal(createHubServiceProof(), undefined);
});
