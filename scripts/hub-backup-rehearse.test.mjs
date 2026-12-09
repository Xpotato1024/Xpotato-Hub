import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import { spawnSync } from 'node:child_process';
import process from 'node:process';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { exportBackup } from '../packages/hub-backup/index.mjs';

const script = fileURLToPath(new URL('./hub-backup-rehearse.mjs', import.meta.url));
const backup = exportBackup({
  workspaceId: 'workspace-1',
  claimIds: ['claim-1'],
  approvals: [{ approvalId: 'approval-1', claimId: 'claim-1' }],
  journal: [{
    receiptId: 'receipt-1',
    recordedAt: '2026-01-01T00:00:00.000Z',
    outcome: 'succeeded',
  }],
});

function run(input, args = []) {
  const result = spawnSync(process.execPath, [
    '--disable-warning=ExperimentalWarning', script, ...args,
  ], { input, encoding: 'utf8' });
  assert.ifError(result.error);
  assert.equal(result.signal, null);
  return result;
}

function assertRejected(result) {
  assert.equal(result.status, 1);
  assert.equal(result.stdout, '');
  assert.equal(result.stderr, 'Backup rehearsal failed.\n');
}

test('rehearses a canonical backup from stdin', () => {
  const result = run(backup);
  assert.equal(result.status, 0);
  assert.equal(result.stdout, 'Backup rehearsal succeeded.\n');
  assert.equal(result.stderr, '');
});

test('rejects a backup with a tampered digest', () => {
  const envelope = JSON.parse(backup);
  const first = envelope.digest[0] === '0' ? '1' : '0';
  envelope.digest = first + envelope.digest.slice(1);
  assertRejected(run(JSON.stringify(envelope)));
});

test('rejects stdin larger than 256 KiB', () => {
  assertRejected(run(Buffer.alloc(256 * 1024 + 1, 0x20)));
});

test('rejects arguments', () => {
  assertRejected(run(backup, ['--help']));
});
