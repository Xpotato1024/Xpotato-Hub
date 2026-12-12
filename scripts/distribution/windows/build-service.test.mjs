import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { buildHubService } from './build-service.mjs';

test('requires an absolute output directory', { skip: process.platform !== 'win32' || process.arch !== 'x64' }, () => {
  assert.throws(() => buildHubService({ outputDirectory: '.' }), /absolute, normalized output directory/);
});

test('compiles x64 service executables and hashes the published verifier', { skip: process.platform !== 'win32' || process.arch !== 'x64' }, () => {
  const scratch = mkdtempSync(join(resolve(tmpdir()), 'build-service-test-'));
  try {
    const outputDirectory = join(scratch, 'output');
    mkdirSync(outputDirectory);
    const { hubServicePath, verifyHubServicePath, verifyHubServiceSha256 } = buildHubService({ outputDirectory });
    assert.deepEqual(readdirSync(outputDirectory).sort(), ['HubService.exe', 'VerifyHubService.exe']);
    assert.equal(hubServicePath, join(outputDirectory, 'HubService.exe'));
    assert.equal(verifyHubServicePath, join(outputDirectory, 'VerifyHubService.exe'));
    assert.equal(readFileSync(hubServicePath).toString('ascii', 0, 2), 'MZ');
    const verifier = readFileSync(verifyHubServicePath);
    assert.equal(verifier.toString('ascii', 0, 2), 'MZ');
    assert.equal(verifyHubServiceSha256, createHash('sha256').update(verifier).digest('hex'));
    const marker = join(outputDirectory, 'keep');
    writeFileSync(marker, 'keep');
    assert.throws(() => buildHubService({ outputDirectory }), /empty, exact directory/);
    assert.equal(readFileSync(marker, 'utf8'), 'keep');
    assert.deepEqual(readFileSync(verifyHubServicePath), verifier);
  } finally {
    rmSync(scratch, { recursive: true });
  }
});
