import { DatabaseSync } from 'node:sqlite';

export const PROVIDER_LOGIN_OPERATION = 'provider-login';
export const SYNTHETIC_PROVIDER = 'synthetic-provider';
const APPLICATION_ID = 0x504c5052;

// The fixture owner applies this schema to a fresh, dedicated database.
export const PROVIDER_LOGIN_FIXTURE_SCHEMA = `
  CREATE TABLE main.fixture_binding (
    singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
    provider TEXT NOT NULL,
    runnerId TEXT NOT NULL,
    endpointId TEXT NOT NULL,
    executionProfileId TEXT NOT NULL,
    enrolledFingerprint TEXT NOT NULL,
    startupGeneration INTEGER NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('active', 'revoked')),
    observedAtMs INTEGER NOT NULL,
    validUntilMs INTEGER NOT NULL
  ) STRICT;
  CREATE TABLE main.fixture_issued (
    requestNonce TEXT PRIMARY KEY,
    operation TEXT NOT NULL,
    provider TEXT NOT NULL,
    runnerId TEXT NOT NULL,
    endpointId TEXT NOT NULL,
    executionProfileId TEXT NOT NULL,
    enrolledFingerprint TEXT NOT NULL,
    startupGeneration INTEGER NOT NULL,
    issuedAtMs INTEGER NOT NULL,
    expiresAtMs INTEGER NOT NULL
  ) STRICT;
  PRAGMA main.application_id = ${APPLICATION_ID};
`;

const requestFields = [
  'operation', 'requestNonce', 'provider', 'runnerId', 'endpointId', 'executionProfileId',
  'enrolledFingerprint', 'startupGeneration', 'issuedAtMs', 'expiresAtMs',
];
const isLabel = (value) => typeof value === 'string'
  && value.length > 0 && value.length <= 64 && !/[^A-Za-z0-9_-]/.test(value);
const isTime = (value) => Number.isSafeInteger(value) && value >= 0;

function readRequest(value) {
  if (!value || Object.getPrototypeOf(value) !== Object.prototype
    || Reflect.ownKeys(value).length !== requestFields.length) return;
  const request = {};
  for (const field of requestFields) {
    const property = Object.getOwnPropertyDescriptor(value, field);
    if (!property?.enumerable || !Object.hasOwn(property, 'value')) return;
    request[field] = property.value;
  }
  if (request.operation !== PROVIDER_LOGIN_OPERATION
    || request.provider !== SYNTHETIC_PROVIDER
    || ![request.requestNonce, request.runnerId, request.endpointId, request.executionProfileId].every(isLabel)
    || typeof request.enrolledFingerprint !== 'string' || request.enrolledFingerprint.length !== 64
    || /[^a-f0-9]/.test(request.enrolledFingerprint)
    || !Number.isSafeInteger(request.startupGeneration)
    || request.startupGeneration <= 0
    || !isTime(request.issuedAtMs) || !isTime(request.expiresAtMs)
    || request.issuedAtMs >= request.expiresAtMs) return;
  return request;
}

const consumeSql = `
  DELETE FROM main.fixture_issued AS issued
  WHERE issued.requestNonce = $requestNonce
    AND issued.operation = $operation
    AND issued.provider = $provider
    AND issued.runnerId = $runnerId
    AND issued.endpointId = $endpointId
    AND issued.executionProfileId = $executionProfileId
    AND issued.enrolledFingerprint = $enrolledFingerprint
    AND issued.startupGeneration = $startupGeneration
    AND issued.issuedAtMs = $issuedAtMs
    AND issued.expiresAtMs = $expiresAtMs
    AND $nowMs < issued.expiresAtMs
    AND EXISTS (
      SELECT 1 FROM main.fixture_binding AS binding
      WHERE binding.singleton = 1 AND binding.status = 'active'
        AND binding.provider = issued.provider
        AND binding.runnerId = issued.runnerId
        AND binding.endpointId = issued.endpointId
        AND binding.executionProfileId = issued.executionProfileId
        AND binding.enrolledFingerprint = issued.enrolledFingerprint
        AND binding.startupGeneration = issued.startupGeneration
        AND binding.observedAtMs BETWEEN issued.issuedAtMs AND $nowMs
        AND binding.validUntilMs > $nowMs
    )`;

function requireFixture(db) {
  if (!(db instanceof DatabaseSync) || db.prepare('PRAGMA main.application_id').get().application_id !== APPLICATION_ID) {
    throw new TypeError('Expected a dedicated provider-login proof fixture');
  }
}

// Pass a pre-opened, fixture-owned database or the literal ':memory:' for an empty proof.
// The fixture owner inspects row state. consume() returns no authorization result.
export function createProviderLoginProof(fixture) {
  const ownsDatabase = fixture === ':memory:';
  const db = ownsDatabase ? new DatabaseSync(':memory:') : fixture;
  if (ownsDatabase) db.exec(PROVIDER_LOGIN_FIXTURE_SCHEMA);
  requireFixture(db);
  return {
    consume(value) {
      const request = readRequest(value);
      if (!request) return;
      db.exec('BEGIN IMMEDIATE');
      try {
        requireFixture(db);
        const nowMs = Date.now();
        if (isTime(nowMs)) db.prepare(consumeSql).run({ ...request, nowMs });
        db.exec('COMMIT');
      } catch (error) {
        db.exec('ROLLBACK');
        throw error;
      }
    },
    [Symbol.dispose]() {
      if (ownsDatabase) db.close();
    },
  };
}
