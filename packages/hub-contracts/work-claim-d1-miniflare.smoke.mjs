import assert from 'node:assert/strict';
import { convertV4MiniflareOptions, Miniflare } from 'miniflare';
import { claimWithD1Proof, d1ProofSchema } from './work-claim-d1.proof.ts';

const miniflare = new Miniflare(convertV4MiniflareOptions({
  modules: true,
  script: 'export default { fetch() { return new Response(null, { status: 204 }); } };',
  d1Databases: { DB: 'hub-work-claim-proof' },
}));
try {
  const db = await miniflare.getD1Database('DB');
  const scope = { workspaceId: 'workspace-a', projectId: 'project-a', repoId: 'repo-a' };
  const keys = [scope.workspaceId, scope.projectId, scope.repoId];
  const runner = { runnerId: 'runner-a' };
  const request = { requestId: 'request-a', workId: 'work-a', scope, expectedRevision: 3 };
  const seeded = await db.batch([
    ...d1ProofSchema.map((sql) => db.prepare(sql)),
    db.prepare('INSERT INTO work VALUES (?, ?, ?, ?, ?, NULL)').bind(request.workId, ...keys, 3),
    db.prepare('INSERT INTO grants VALUES (?, ?, ?, ?, ?)').bind(runner.runnerId, ...keys, 1),
  ]);
  assert.ok(seeded.every((result) => result.success));
  assert.deepEqual(await claimWithD1Proof(db, runner, request), {
    requestId: request.requestId, expectedRevision: 3, status: 'denied',
  });
  const renewed = await db.prepare('UPDATE grants SET expires_at_ms = ? WHERE runner_id = ?')
    .bind(4_102_444_800_000, runner.runnerId).run();
  assert.ok(renewed.success);
  const retry = { ...request, requestId: 'request-b' };
  const receipt = { requestId: retry.requestId, expectedRevision: 3, status: 'claimed', revision: 4 };
  assert.deepEqual(await claimWithD1Proof(db, runner, retry), receipt);
  const revoked = await db.prepare('DELETE FROM grants WHERE runner_id = ?').bind(runner.runnerId).run();
  assert.ok(revoked.success);
  assert.deepEqual(await claimWithD1Proof(db, runner, retry), receipt);
  const work = await db.prepare('SELECT revision, claimed_by FROM work WHERE work_id = ?').bind(request.workId).first();
  assert.deepEqual(work, { revision: 4, claimed_by: runner.runnerId });
  console.log('Local Miniflare D1 smoke passed');
} finally {
  await miniflare.dispose();
}
