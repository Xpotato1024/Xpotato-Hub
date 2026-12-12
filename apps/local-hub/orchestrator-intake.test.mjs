import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { createOrchestratorIntake, openOrchestratorBriefStore } from './orchestrator-intake.mjs';

const principal = { id: 'orch-1', kind: 'agent', role: 'orchestrator' };
const brief = { projectId: 'project-one', commandId: 'cmd-1', title: '  要件を整理する ', objective: '重複  を整理する' };
const standing = { actorId: principal.id, projectId: brief.projectId, action: 'brief-intake',
  sourceRef: 'trusted-ref-1', grantRef: 'grant-1', notBeforeMs: 1, expiresAtMs: 100 };
function fixture(t, dependencies = {}) {
  const directory = mkdtempSync(join(tmpdir(), 'hub-brief-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const file = join(directory, 'intake.sqlite');
  const open = ({ create = false, ...override } = {}) => openOrchestratorBriefStore(file, {
    resolveStanding: async request => {
      assert.deepEqual(request, { actorId: principal.id, projectId: brief.projectId, commandId: brief.commandId });
      return standing;
    },
    now: () => 40, ...dependencies, ...override,
  }, { create });
  return { open, file };
}

test('persist sanitized receipt, stable replay after reopen, and never convey dispatch authority', async t => {
  const { open, file } = fixture(t);
  assert.equal(open(), null);
  let store = open({ create: true });
  const first = await store.acceptBrief(principal, brief);
  store.close();
  store = open();
  try {
    assert.deepEqual(first, { receiptId: first.receiptId, projectId: 'project-one', state: 'pending', dispatchAuthorized: false });
    assert.match(first.receiptId, /^[a-f0-9]{64}$/);
    assert.deepEqual(await store.acceptBrief(principal, { ...brief, title: '要件を整理する', objective: '重複 を整理する' }), first);
    await assert.rejects(store.acceptBrief(principal, { ...brief, title: 'another' }), { status: 409 });
    const db = new DatabaseSync(file, { readOnly: true });
    try {
      const row = db.prepare('SELECT title,objective,sourceRef FROM intake_orchestrator_brief').all();
      assert.deepEqual(row.map(value => ({ ...value })), [{ title: '要件を整理する', objective: '重複 を整理する', sourceRef: 'trusted-ref-1' }]);
      const tables = db.prepare('SELECT name FROM sqlite_schema WHERE type = ?').all('table');
      assert.deepEqual(tables.map(table => table.name), ['intake_orchestrator_brief']);
    } finally { db.close(); }
  } finally { store.close(); }
});

test('reject spoofed identity, privilege fields, control characters and wrong host scope', async t => {
  const { open } = fixture(t, { resolveStanding: async () => ({ ...standing, projectId: 'project-two' }) });
  const store = open({ create: true });
  try {
    await assert.rejects(store.acceptBrief({ ...principal, role: 'worker' }, brief), { status: 403 });
    for (const extra of [{ actorId: 'owner' }, { sourceRef: 'spoof-ref' }, { dispatchAuthorized: true }])
      await assert.rejects(store.acceptBrief(principal, { ...brief, ...extra }), { status: 400 });
    await assert.rejects(store.acceptBrief(principal, { ...brief, title: 'abc\u202Edef' }), { status: 400 });
    await assert.rejects(store.acceptBrief(principal, brief), { status: 403 });
  } finally { store.close(); }
});

test('check grant expiry again at commit, and never replay from another source reference', async t => {
  const { open } = fixture(t);
  let clock = [90, 100];
  let store = open({ create: true, now: () => clock.shift() });
  try {
    await assert.rejects(store.acceptBrief(principal, brief), { status: 403 });
  } finally { store.close(); }
  store = open();
  try { await store.acceptBrief(principal, brief); }
  finally { store.close(); }
  store = open({ resolveStanding: async () => ({ ...standing, sourceRef: 'different-ref' }) });
  try { await assert.rejects(store.acceptBrief(principal, brief), { status: 409 }); }
  finally { store.close(); }
});


test('recover lost response using only project and command; reject expired and changed-source lookups', async t => {
  const { open } = fixture(t);
  const selector = { projectId: brief.projectId, commandId: brief.commandId };
  let store = open({ create: true });
  let accepted;
  try {
    await assert.rejects(store.readBriefReceipt(principal, selector), { status: 404 });
    accepted = await store.acceptBrief(principal, brief);
  } finally { store.close(); }
  store = open();
  try {
    assert.deepEqual(await store.readBriefReceipt(principal, selector), accepted);
    await assert.rejects(store.readBriefReceipt({ ...principal, role: 'resident' }, selector), { status: 403 });
    await assert.rejects(store.readBriefReceipt(principal, { ...selector, runId: 'none' }), { status: 400 });
  } finally { store.close(); }
  for (const [override, status, requester = principal] of [
    [{ now: () => 100 }, 403],
    [{ resolveStanding: async () => ({ ...standing, sourceRef: 'different-source' }) }, 404],
    [{ resolveStanding: async ({ actorId }) => ({ ...standing, actorId }) }, 404, { ...principal, id: 'other-orchestrator' }],
  ]) {
    store = open(override);
    try {
      await assert.rejects(store.readBriefReceipt(requester, selector), { status });
    } finally { store.close(); }
  }
});

test('lost ACK recovery checks expiry after the standing lookup resumes', async () => {
  const db = new DatabaseSync(':memory:');
  let time = 40;
  let expireAfterLookup = false;
  try {
    const acceptBrief = createOrchestratorIntake(db, {
      resolveStanding: async () => standing,
      now: () => {
        if (expireAfterLookup) queueMicrotask(() => { time = standing.expiresAtMs; });
        return time;
      },
    }, { create: true });
    const accepted = await acceptBrief(principal, brief);
    const selector = { projectId: brief.projectId, commandId: brief.commandId };
    assert.deepEqual(await acceptBrief.readBriefReceipt(principal, selector), accepted);
    expireAfterLookup = true;
    await assert.rejects(acceptBrief.readBriefReceipt(principal, selector), { status: 403 });
  } finally { db.close(); }
});

test('replacing the standing grant cannot read or replay a durable receipt with identical source and content', async t => {
  let active = standing;
  const { open, file } = fixture(t, { resolveStanding: async () => active });
  const selector = { projectId: brief.projectId, commandId: brief.commandId };
  let store = open({ create: true });
  const accepted = await store.acceptBrief(principal, brief);
  store.close();
  store = open();
  try {
    assert.deepEqual(await store.readBriefReceipt(principal, selector), accepted);
    assert.deepEqual(await store.acceptBrief(principal, brief), accepted);
    active = { ...standing, grantRef: 'grant-2' };
    await assert.rejects(store.readBriefReceipt(principal, selector), { status: 404 });
    await assert.rejects(store.acceptBrief(principal, brief), { status: 409 });
    const db = new DatabaseSync(file, { readOnly: true });
    try {
      assert.deepEqual(db.prepare('SELECT grantRef FROM intake_orchestrator_brief').all()
        .map(row => row.grantRef), [standing.grantRef]);
    } finally { db.close(); }
  } finally { store.close(); }
});
