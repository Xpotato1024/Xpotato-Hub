import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { Readable } from 'node:stream';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { runInspectBackup } from './inspect-cli.mjs';
import { exportBackup, MAX_BYTES } from './index.mjs';

const workspaceId = 'synthetic-owner';
const backup = exportBackup({
  workspaceId, claimIds: ['synthetic-claim'],
  approvals: [{ approvalId: 'synthetic-approval', claimId: 'synthetic-claim' }],
  journal: [],
});

test('source inspect-backup returns counts only for the exact workspace', () => {
  const entry = fileURLToPath(new URL('../../scripts/inspect-backup.mjs', import.meta.url));
  const invoke = (args, input = backup) => {
    const result = spawnSync(process.execPath, [entry, ...args], { input, encoding: 'utf8' });
    assert.ifError(result.error);
    return result;
  };
  const result = invoke([workspaceId]);
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), {
    version: 1,
    counts: { claims: 1, approvals: 1, journal: 0 },
    validation: { contract: 'verified', workspaceScope: 'matched' },
  });
  for (const [args, input, diagnostic] of [
    [['synthetic-owner-other'], backup, 'Backup does not match the expected workspace.'],
    [['Synthetic-owner'], backup, 'Usage: node scripts/inspect-backup.mjs WORKSPACE_ID'],
    [[`${workspaceId}\n`], backup, 'Usage: node scripts/inspect-backup.mjs WORKSPACE_ID'],
    [[], backup, 'Usage: node scripts/inspect-backup.mjs WORKSPACE_ID'],
    [[workspaceId, 'restore'], backup, 'Usage: node scripts/inspect-backup.mjs WORKSPACE_ID'],
    [[workspaceId], `${backup}\n`, 'Backup failed contract validation.'],
    [[workspaceId], backup.replaceAll('synthetic-claim', 'changed-claim'), 'Backup failed contract validation.'],
    [[workspaceId], Buffer.from([0xc3, 0x28]), 'Backup inspection requires valid UTF-8.'],
  ]) {
    const rejected = invoke(args, input);
    assert.equal(rejected.status, 1, rejected.stderr);
    assert.equal(rejected.stdout, '');
    assert.equal(rejected.stderr, `${diagnostic}\n`);
  }
});

test('inspect-backup stops at the cumulative stdin byte limit', async () => {
  async function* oversize() {
    yield Buffer.alloc(MAX_BYTES);
    yield Buffer.from(' ');
    assert.fail('Oversized input was drained');
  }
  for (const [stdin, diagnostic] of [
    [oversize(), 'Backup input exceeds the byte limit.'],
    [Readable.from([Buffer.alloc(MAX_BYTES)]), 'Backup failed contract validation.'],
    [Readable.from([backup]), 'Backup inspection requires raw bytes on stdin.'],
    [{ isTTY: true }, 'Pipe backup bytes to stdin.'],
  ]) {
    const errors = [];
    assert.equal(await runInspectBackup([workspaceId], {
      stdin, stdout: { write: () => assert.fail('Unexpected output') },
      stderr: { write: value => errors.push(value) },
    }), 1);
    assert.deepEqual(errors, [`${diagnostic}\n`]);
  }
});
