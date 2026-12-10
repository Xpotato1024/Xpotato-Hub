import { createHash } from 'node:crypto';

const idPattern = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const captureKeys = ['actorId', 'commandId', 'scopeId', 'kind', 'text', 'sourceRef'];
const draftFields = ['project', 'title', 'owner', 'nextAction'];

export const INTAKE_DRAFT_MAX_BYTES = 4096;
const sha256 = value => createHash('sha256').update(value, 'utf8').digest('hex');
const identityHash = parts => sha256(JSON.stringify(parts));
const validId = value => typeof value === 'string' && idPattern.test(value);
const fail = (status, code) => Object.assign(new Error(code), { status });

function boundedText(value, maxBytes) {
  return typeof value === 'string' && value.length <= maxBytes && Buffer.byteLength(value, 'utf8') <= maxBytes &&
    value.isWellFormed() && !value.includes('\0') && Boolean(value.trim());
}

export function validateCapture(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value) ||
      Object.keys(value).length !== captureKeys.length || !captureKeys.every(key => Object.hasOwn(value, key))) {
    throw fail(400, 'invalid-intake-capture');
  }
  const { actorId, commandId, scopeId, kind, text, sourceRef } = value;
  const maxTextBytes = kind === 'self-note' ? 500 : 1_048_576;
  if (!validId(actorId) || !validId(commandId) || !validId(scopeId) ||
      !['self-note', 'shared-text'].includes(kind) || !boundedText(text, maxTextBytes) ||
      (kind === 'self-note' ? sourceRef !== null || /[\r\n]/.test(text) : !validId(sourceRef))) {
    throw fail(400, 'invalid-intake-capture');
  }
  return { actorId, commandId, scopeId, kind, text, sourceRef };
}

function parseDraft(text) {
  let draft;
  if (!boundedText(text, INTAKE_DRAFT_MAX_BYTES)) throw fail(400, 'invalid-intake-draft');
  try {
    draft = JSON.parse(text);
  } catch {
    throw fail(400, 'invalid-intake-draft');
  }
  if (!draft || typeof draft !== 'object' || Array.isArray(draft) ||
      Object.entries(draft).some(([key, value]) => !draftFields.includes(key) ||
        !boundedText(value, 500) || /[\r\n]/.test(value))) {
    throw fail(400, 'invalid-intake-draft');
  }
  return draft;
}

function transaction(db, operation) {
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = operation();
    db.exec('COMMIT');
    return result;
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

// The caller supplies an authorized identity and scope. This read only grants
// access to the actor's own manual notes and never selects a source reference.
export function readIntakeSelfNote(db, { actorId, scopeId, candidateId }) {
  if (!validId(actorId) || !validId(scopeId) ||
      typeof candidateId !== 'string' || !/^[a-f0-9]{64}$/.test(candidateId)) {
    throw fail(400, 'invalid-intake-lookup');
  }
  const row = db.prepare(`SELECT c.candidateId, c.scopeId, c.kind, c.sourceSha256, c.excerpt
    FROM intake_capture_candidate c
    WHERE c.candidateId = ? AND c.scopeId = ? AND c.kind = 'self-note'
      AND EXISTS (SELECT 1 FROM intake_capture_receipt r
        WHERE r.actorId = ? AND r.candidateId = c.candidateId)`).get(candidateId, scopeId, actorId);
  return row ? { candidate: { ...row } } : null;
}

function describeDraft(preview, version) {
  return {
    preview,
    missingFields: draftFields.filter(field => !Object.hasOwn(preview, field)),
    version,
  };
}

export function readIntakeSelfNoteWithDraft(db, lookup) {
  const saved = readIntakeSelfNote(db, lookup);
  if (!saved || !db.prepare(`SELECT 1 FROM sqlite_schema
    WHERE type = 'table' AND name = 'intake_self_note_draft'`).get()) return saved;

  const row = db.prepare(`SELECT version, draft FROM intake_self_note_draft
    WHERE candidateId = ?`).get(saved.candidate.candidateId);
  return row ? { ...saved, draft: describeDraft(JSON.parse(row.draft), row.version) } : saved;
}

const SELF_NOTE_PAGE_SIZE = 100;

// Return one page of owned self-note IDs in ascending binary order.
export function listIntakeSelfNoteIds(db, { actorId, scopeId }, afterId) {
  if (!validId(actorId) || !validId(scopeId) ||
      (afterId !== undefined && (typeof afterId !== 'string' || !/^[a-f0-9]{64}$/.test(afterId)))) {
    throw fail(400, 'invalid-intake-lookup');
  }
  const ids = db.prepare(`SELECT c.candidateId
    FROM intake_capture_candidate c
    WHERE c.scopeId = ? AND c.kind = 'self-note'
      AND c.candidateId COLLATE BINARY > ?
      AND EXISTS (SELECT 1 FROM intake_capture_receipt r
        WHERE r.actorId = ? AND r.candidateId = c.candidateId)
    ORDER BY c.candidateId COLLATE BINARY ASC
    LIMIT ?`).all(scopeId, afterId ?? '', actorId, SELF_NOTE_PAGE_SIZE + 1).map(row => row.candidateId);
  const candidateIds = ids.slice(0, SELF_NOTE_PAGE_SIZE);
  return {
    candidateIds,
    nextCursor: ids.length > candidateIds.length ? candidateIds.at(-1) : null,
  };
}

// The caller owns a dedicated private SQLite connection and supplies the acting identity,
// authorized scope and an immutable, opaque reference for shared UTF-8 text.
// Capture returns private candidate metadata. Future reads must verify the requesting
// actor's access to the specific source before returning its reference or contents.
// Candidate identity and scope authorization do not grant source access.
export function createIntakeCore(db) {
  db.exec('PRAGMA busy_timeout = 3000');
  transaction(db, () => db.exec(`
    CREATE TABLE IF NOT EXISTS intake_capture_candidate (
      candidateId TEXT PRIMARY KEY NOT NULL,
      scopeId TEXT NOT NULL,
      kind TEXT NOT NULL,
      sourceSha256 TEXT NOT NULL,
      sourceRef TEXT,
      excerpt TEXT,
      CHECK ((kind = 'self-note' AND sourceRef IS NULL AND excerpt IS NOT NULL) OR
             (kind = 'shared-text' AND sourceRef IS NOT NULL AND excerpt IS NULL))
    ) STRICT;
    CREATE TABLE IF NOT EXISTS intake_capture_receipt (
      actorId TEXT NOT NULL,
      commandId TEXT NOT NULL,
      requestHash TEXT NOT NULL,
      candidateId TEXT NOT NULL REFERENCES intake_capture_candidate(candidateId),
      PRIMARY KEY (actorId, commandId)
    ) STRICT;
  `));

  const findReceipt = db.prepare('SELECT requestHash, candidateId FROM intake_capture_receipt WHERE actorId = ? AND commandId = ?');
  const findCandidate = db.prepare(`SELECT candidateId, scopeId, kind, sourceSha256, sourceRef, excerpt
    FROM intake_capture_candidate WHERE candidateId = ?`);
  const insertCandidate = db.prepare(`INSERT INTO intake_capture_candidate
    (candidateId, scopeId, kind, sourceSha256, sourceRef, excerpt) VALUES (?, ?, ?, ?, ?, ?)
    ON CONFLICT(candidateId) DO NOTHING`);
  const insertReceipt = db.prepare(`INSERT INTO intake_capture_receipt
    (actorId, commandId, requestHash, candidateId) VALUES (?, ?, ?, ?)`);

  return {
    capture(value) {
      const { actorId, commandId, scopeId, kind, text, sourceRef } = validateCapture(value);
      const sourceSha256 = sha256(text);
      const requestHash = identityHash(['intake-capture-v1', scopeId, kind, sourceSha256, sourceRef]);
      const identity = kind === 'shared-text'
        ? [scopeId, kind, 'text/plain', sourceSha256]
        : [scopeId, kind, actorId, commandId];
      const candidateId = identityHash(['intake-candidate-v1', ...identity]);
      const excerpt = kind === 'self-note' ? text : null;

      return transaction(db, () => {
        const receipt = findReceipt.get(actorId, commandId);
        if (receipt && receipt.requestHash !== requestHash) throw fail(409, 'intake-command-conflict');
        if (!receipt) {
          insertCandidate.run(candidateId, scopeId, kind, sourceSha256, sourceRef, excerpt);
          insertReceipt.run(actorId, commandId, requestHash, candidateId);
        }
        const candidate = findCandidate.get(receipt?.candidateId ?? candidateId);
        if (!candidate || candidate.candidateId !== candidateId || candidate.scopeId !== scopeId ||
            candidate.kind !== kind || candidate.sourceSha256 !== sourceSha256 || candidate.excerpt !== excerpt ||
            (kind === 'shared-text' && !validId(candidate.sourceRef))) {
          throw fail(409, 'intake-candidate-conflict');
        }
        return { candidate: { candidateId, scopeId, kind, sourceSha256, excerpt } };
      });
    },

    prepareSelfNote(lookup, text) {
      const { candidateId, expectedVersion } = lookup;
      if (!Number.isSafeInteger(expectedVersion) || expectedVersion < 0 || expectedVersion >= Number.MAX_SAFE_INTEGER) {
        throw fail(400, 'invalid-intake-prepare');
      }
      const preview = parseDraft(text);

      return transaction(db, () => {
        if (!readIntakeSelfNote(db, lookup)) return null;
        db.exec(`CREATE TABLE IF NOT EXISTS intake_self_note_draft (
          candidateId TEXT PRIMARY KEY NOT NULL REFERENCES intake_capture_candidate(candidateId),
          version INTEGER NOT NULL CHECK (version BETWEEN 1 AND 9007199254740991),
          draft TEXT NOT NULL
        ) STRICT`);
        const latest = db.prepare('SELECT version FROM intake_self_note_draft WHERE candidateId = ?').get(candidateId);
        const version = latest?.version ?? 0;
        if (version !== expectedVersion) throw fail(409, `intake-draft-version-conflict ${version}`);
        db.prepare(`INSERT INTO intake_self_note_draft (candidateId, version, draft) VALUES (?, ?, ?)
          ON CONFLICT(candidateId) DO UPDATE SET version = excluded.version, draft = excluded.draft`)
          .run(candidateId, version + 1, JSON.stringify(preview));
        return describeDraft(preview, version + 1);
      });
    },
  };
}
