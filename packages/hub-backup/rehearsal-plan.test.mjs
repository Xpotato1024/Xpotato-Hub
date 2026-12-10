import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import test from 'node:test';
import { exportBackup } from './index.mjs';
import { previewRestore } from './rehearsal-plan.mjs';

const snapshot = {
  workspaceId: 'workspace-1',
  claimIds: ['claim-1', 'claim-2'],
  approvals: [{ approvalId: 'approval-1', claimId: 'claim-1' }],
  journal: [{ receiptId: 'receipt-1', recordedAt: '2026-01-01T00:00:00.000Z', outcome: 'succeeded' }],
};
const text = exportBackup(snapshot);

test('previews only version, counts, and validation status', async () => {
  const expected = {
    version: 1,
    counts: { claims: 2, approvals: 1, journal: 1 },
    validation: { contract: 'verified', workspaceScope: 'matched' },
  };
  assert.deepEqual(await previewRestore(Buffer.from(text), { expectedWorkspaceId: 'workspace-1' }), expected);
  const bytes = new Uint8Array(Buffer.from(`!${text}!`)).subarray(1, -1);
  assert.deepEqual(await previewRestore(bytes), {
    ...expected,
    validation: { contract: 'verified', workspaceScope: 'unchecked' },
  });
});

test('rejects a valid backup from a different workspace', async () => {
  await assert.rejects(
    previewRestore(Buffer.from(text), { expectedWorkspaceId: 'workspace-2' }),
    { message: 'Backup does not match the expected workspace' },
  );
});

test('rejects invalid fields, tampering, unsupported versions, and noncanonical JSON', async () => {
  const cases = [
    text.replace('"workspaceId":', '"connectionCredentials":"synthetic-secret","workspaceId":'),
    text.replace('workspace-1', 'workspace-2'),
    text.replace('"version":1', '"version":2'),
    text.replace('"version":1', '"version":1,"version":1'),
    `${text.slice(0, -1)} synthetic-secret`,
  ];
  for (const input of cases) {
    await assert.rejects(previewRestore(Buffer.from(input)), {
      message: 'Backup failed contract validation',
    });
  }
});

test('requires bounded UTF-8 bytes and preserves a BOM for contract validation', async () => {
  await assert.rejects(previewRestore(text), {
    message: 'Restore preview requires pre-read bytes',
  });
  await assert.rejects(previewRestore(Buffer.from('あ'.repeat(100_000))), {
    message: 'Restore preview exceeds 256 KiB',
  });
  await assert.rejects(previewRestore(Uint8Array.of(0xff)), {
    message: 'Restore preview requires valid UTF-8',
  });
  await assert.rejects(previewRestore(Buffer.from(`\uFEFF${text}`)), {
    message: 'Backup failed contract validation',
  });
});
