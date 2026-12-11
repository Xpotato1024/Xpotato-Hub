import { createHash } from 'node:crypto';
import { openPrivateIntakeExtension } from './intake-store.mjs';

export function openOrchestratorBriefStore(path, dependencies, options) {
  return openPrivateIntakeExtension(path, db => {
    const acceptBrief = createOrchestratorIntake(db, dependencies, options);
    return { acceptBrief, readBriefReceipt: acceptBrief.readBriefReceipt };
  }, options);
}

const id = value => typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(value);
const fail = (status, message) => Object.assign(new Error(message), { status });
const hash = parts => createHash('sha256').update(JSON.stringify(parts), 'utf8').digest('hex');
const shape = (value, keys) => value && Object.getPrototypeOf(value) === Object.prototype &&
  Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));

function briefText(value, cap) {
  if (typeof value !== 'string' || !value.isWellFormed() || /[\u0000-\u001F\u007F-\u009F\u202A-\u202E\u2066-\u2069]/u.test(value))
    throw fail(400, 'invalid-orchestrator-brief');
  const clean = value.trim().normalize('NFC').replace(/ {2,}/g, ' ');
  if (!clean || Buffer.byteLength(clean, 'utf8') > cap) throw fail(400, 'invalid-orchestrator-brief');
  return clean;
}

// Private intake store, not the canonical workflow or Runner queue. The
// launcher authenticates principal; resolveStanding is a trusted host lookup,
// never request data. This receipt never conveys task or dispatch authority.
export function createOrchestratorIntake(db, { resolveStanding, now = Date.now }, { create = false, requireResidentHandoff = false } = {}) {
  if (typeof resolveStanding !== 'function') throw new TypeError('standing intake authority required');
  if (create) db.exec(`
    CREATE TABLE IF NOT EXISTS intake_orchestrator_brief (
      actorId TEXT NOT NULL,
      projectId TEXT NOT NULL,
      commandId TEXT NOT NULL,
      receiptId TEXT NOT NULL UNIQUE,
      requestHash TEXT NOT NULL,
      sourceRef TEXT NOT NULL,
      grantRef TEXT NOT NULL,
      title TEXT NOT NULL,
      objective TEXT NOT NULL,
      receivedAt INTEGER NOT NULL,
      PRIMARY KEY (actorId, projectId, commandId)
    ) STRICT;`);
  const read = db.prepare(`SELECT receiptId, requestHash FROM intake_orchestrator_brief
    WHERE actorId = ? AND projectId = ? AND commandId = ? AND sourceRef = ? AND grantRef = ?`);
  const insert = db.prepare(`INSERT INTO intake_orchestrator_brief VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(actorId, projectId, commandId) DO NOTHING`);
  function actor(principal) {
    if (principal?.kind !== 'agent' || principal?.role !== 'orchestrator' || !id(principal.id))
      throw fail(403, 'orchestrator-intake-denied');
    return principal.id;
  }
  function validAt() {
    const at = now();
    if (!Number.isSafeInteger(at) || at < 0) throw fail(503, 'orchestrator-intake-clock');
    return at;
  }
  function checkGrantWindow(grant, at) {
    if (!Number.isSafeInteger(grant.notBeforeMs) || !Number.isSafeInteger(grant.expiresAtMs) ||
        at < grant.notBeforeMs || at >= grant.expiresAtMs)
      throw fail(403, 'orchestrator-intake-denied');
  }
  async function authority(actorId, projectId, commandId) {
    const grant = await resolveStanding({ actorId, projectId, commandId });
    const receivedAt = validAt();
    if (!grant || grant.actorId !== actorId || grant.projectId !== projectId ||
        grant.action !== 'brief-intake' || !id(grant.sourceRef) || !id(grant.grantRef))
      throw fail(403, 'orchestrator-intake-denied');
    checkGrantWindow(grant, receivedAt);
    // A launcher configured for resident handoffs is bound to host-verified
    // source data. Neither resident identity nor verification can be supplied
    // through MCP; the standing lookup is responsible for verification.
    if (requireResidentHandoff) {
      const resident = grant.residentHandoff;
      if (!shape(resident, ['sourceRef', 'residentId', 'projectId', 'commandId', 'orchestratorId', 'title', 'objective']) ||
          !id(resident.residentId) || resident.sourceRef !== grant.sourceRef ||
          resident.projectId !== projectId || resident.commandId !== commandId || resident.orchestratorId !== actorId)
        throw fail(403, 'resident-handoff-denied');
      let contentHash;
      try {
        contentHash = hash(['orchestrator-brief-v1', projectId, grant.sourceRef,
          briefText(resident.title, 240), briefText(resident.objective, 1200)]);
      } catch { throw fail(403, 'resident-handoff-denied'); }
      return { grant, receivedAt, contentHash };
    }
    return { grant, receivedAt, contentHash: null };
  }
  const receipt = (receiptId, projectId) => ({ receiptId, projectId, state: 'pending', dispatchAuthorized: false });
  async function readBriefReceipt(principal, input) {
    const actorId = actor(principal);
    if (!shape(input, ['projectId', 'commandId']) || !id(input.projectId) || !id(input.commandId))
      throw fail(400, 'invalid-orchestrator-receipt');
    const { projectId, commandId } = input;
    const { grant, contentHash } = await authority(actorId, projectId, commandId);
    checkGrantWindow(grant, validAt());
    const row = read.get(actorId, projectId, commandId, grant.sourceRef, grant.grantRef);
    if (!row || (contentHash !== null && row.requestHash !== contentHash))
      throw fail(404, 'orchestrator-receipt-not-found');
    return receipt(row.receiptId, projectId);
  }
  async function saveOrchestratorBrief(principal, input) {
    const actorId = actor(principal);
    if (!shape(input, ['projectId', 'commandId', 'title', 'objective']) ||
        !id(input.projectId) || !id(input.commandId)) throw fail(400, 'invalid-orchestrator-brief');
    const { projectId, commandId } = input;
    const title = briefText(input.title, 240), objective = briefText(input.objective, 1200);
    const { grant, receivedAt, contentHash } = await authority(actorId, projectId, commandId);
    const requestHash = hash(['orchestrator-brief-v1', projectId, grant.sourceRef, title, objective]);
    if (contentHash !== null && contentHash !== requestHash) throw fail(403, 'resident-handoff-denied');
    const receiptId = hash(['orchestrator-receipt-v1', actorId, projectId, commandId]);
    db.exec('BEGIN IMMEDIATE');
    try {
      checkGrantWindow(grant, validAt());
      insert.run(actorId, projectId, commandId, receiptId, requestHash,
        grant.sourceRef, grant.grantRef, title, objective, receivedAt);
      const row = read.get(actorId, projectId, commandId, grant.sourceRef, grant.grantRef);
      if (row?.receiptId !== receiptId || row.requestHash !== requestHash)
        throw fail(409, 'orchestrator-intake-command-conflict');
      db.exec('COMMIT');
      return receipt(receiptId, projectId);
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  }
  return Object.assign(saveOrchestratorBrief, { readBriefReceipt });
}
