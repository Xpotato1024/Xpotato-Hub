import { Buffer } from 'node:buffer';
import { createHash } from 'node:crypto';

const FORMAT = 'hub-workspace-logical';
const VERSION = 1;
export const MAX_BYTES = 256 * 1024;
const MAX_RECORDS = 512;
const ID = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
const OUTCOMES = new Set(['succeeded', 'failed']);
const plans = new WeakMap();

function requireFields(value, fields) {
  if (value === null || typeof value !== 'object' || Array.isArray(value) ||
      Reflect.ownKeys(value).length !== fields.length ||
      fields.some((field) => !Object.hasOwn(value, field))) {
    throw new Error('Invalid backup schema');
  }
}

export function isBackupId(value) {
  return typeof value === 'string' && value.length <= 64 && ID.test(value) && !/\s/.test(value);
}

function requireId(value) {
  if (!isBackupId(value)) {
    throw new Error('Invalid normalized backup ID');
  }
}

function validateRecords(records, validateRecord) {
  if (!Array.isArray(records) || records.length > MAX_RECORDS) {
    throw new Error('Invalid backup record count');
  }
  const ids = new Set();
  for (const record of records) {
    const id = validateRecord(record);
    requireId(id);
    if (ids.has(id)) throw new Error('Duplicate backup ID');
    ids.add(id);
  }
  return ids;
}

function validatePayload(payload) {
  requireFields(payload, ['workspaceId', 'claimIds', 'approvals', 'journal']);
  requireId(payload.workspaceId);
  const claimIds = validateRecords(payload.claimIds, (id) => id);
  validateRecords(payload.approvals, (approval) => {
    requireFields(approval, ['approvalId', 'claimId']);
    if (!claimIds.has(approval.claimId)) throw new Error('Unknown approval claim ID');
    return approval.approvalId;
  });
  validateRecords(payload.journal, (receipt) => {
    requireFields(receipt, ['receiptId', 'recordedAt', 'outcome']);
    const { recordedAt, outcome } = receipt;
    const time = typeof recordedAt === 'string' && recordedAt.length === 24 &&
      TIMESTAMP.test(recordedAt) ? Date.parse(recordedAt) : NaN;
    if (!Number.isFinite(time) || new Date(time).toISOString() !== recordedAt ||
        !OUTCOMES.has(outcome)) {
      throw new Error('Invalid historical journal receipt');
    }
    return receipt.receiptId;
  });
}

function canonicalJson(value) {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (value !== null && typeof value === 'object') {
    const fields = Object.getOwnPropertyNames(value).sort().map((key) =>
      `${JSON.stringify(key)}:${canonicalJson(value[key])}`);
    return `{${fields.join(',')}}`;
  }
  return JSON.stringify(value);
}

function integrityDigest(body) {
  return createHash('sha256').update(canonicalJson(body), 'utf8').digest('hex');
}

function requireBoundedText(text) {
  if (typeof text !== 'string' || text.length > MAX_BYTES ||
      Buffer.byteLength(text, 'utf8') > MAX_BYTES) {
    throw new Error('Backup exceeds format size limit or is not text');
  }
}

/** Encode a consistent snapshot of the supported logical fields. */
export function exportBackup(payload) {
  validatePayload(payload);
  const body = { format: FORMAT, version: VERSION, payload };
  const text = canonicalJson({ ...body, digest: integrityDigest(body) });
  requireBoundedText(text);
  return text;
}

function decodeBackup(text) {
  requireBoundedText(text);
  const envelope = JSON.parse(text);
  requireFields(envelope, ['format', 'version', 'payload', 'digest']);
  const { format, version, payload, digest } = envelope;
  if (format !== FORMAT || version !== VERSION) throw new Error('Unsupported backup format');
  validatePayload(payload);
  if (digest !== integrityDigest({ format, version, payload })) {
    throw new Error('Backup digest mismatch');
  }
  if (text !== canonicalJson(envelope)) throw new Error('Backup JSON must be canonical');
  return payload;
}

/** Verify the logical export for one exact workspace without opening a restore target. */
export function inspectBackup(text, expectedWorkspaceId) {
  requireId(expectedWorkspaceId);
  const { workspaceId, claimIds, approvals, journal } = decodeBackup(text);
  if (workspaceId !== expectedWorkspaceId) return null;
  return {
    version: VERSION,
    counts: { claims: claimIds.length, approvals: approvals.length, journal: journal.length },
    validation: { contract: 'verified', workspaceScope: 'matched' },
  };
}

/** Validate before reading target metadata and bind a single-use plan to that target. */
export async function planImport(text, store) {
  const { workspaceId, claimIds, approvals, journal } = decodeBackup(text);
  const target = await store.readTarget();
  requireFields(target, ['empty', 'generation']);
  const { empty, generation } = target;
  if (!Number.isSafeInteger(generation) || generation < 0 || typeof empty !== 'boolean') {
    throw new Error('Invalid restore target metadata');
  }
  if (!empty) throw new Error('Restore target is not empty');

  const replacement = Object.freeze({
    workspaceId,
    reconciliation: Object.freeze({
      claimIds: Object.freeze(claimIds),
      approvals: Object.freeze(approvals.map((approval) => Object.freeze(approval))),
      journal: Object.freeze(journal.map((receipt) => Object.freeze({
        ...receipt,
        kind: 'historical-receipt',
      }))),
    }),
  });
  const plan = Object.freeze({});
  plans.set(plan, { store, expectedGeneration: generation, replacement });
  return plan;
}

/** Delegate the emptiness check, generation check and full replacement to one atomic port call. */
export async function applyImport(plan) {
  const pending = plans.get(plan);
  if (!pending) throw new Error('Invalid or consumed import plan');
  plans.delete(plan);
  const { store, expectedGeneration, replacement } = pending;
  const applied = await store.replaceIfEmpty({ expectedGeneration, replacement });
  if (applied !== true) throw new Error('Restore target changed or replacement was rejected');
}
