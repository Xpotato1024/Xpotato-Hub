import { DatabaseSync } from 'node:sqlite';

function fields(input, keys) {
  if (input === null || typeof input !== 'object') return;
  const prototype = Object.getPrototypeOf(input);
  if (prototype !== Object.prototype && prototype !== null) return;
  const descriptors = Object.getOwnPropertyDescriptors(input);
  if (Reflect.ownKeys(descriptors).length !== keys.length ||
      !keys.every(key => Object.hasOwn(descriptors, key) && Object.hasOwn(descriptors[key], 'value'))) return;
  return Object.fromEntries(keys.map(key => [key, descriptors[key].value]));
}

const isCounter = value => Number.isInteger(value) && value >= 0 && value <= 0xffffffff;
const scopeMatch = `issuer COLLATE BINARY = :issuer AND origin COLLATE BINARY = :origin
  AND rp_id COLLATE BINARY = :rpID AND credential_id COLLATE BINARY = :credentialId`;

// Use an idle connection with no unfinished statements. The callback owns its
// transaction and rejects a caller's active transaction.
export function createOwnerCredentialCounter(db) {
  if (arguments.length !== 1 || !(db instanceof DatabaseSync)) {
    throw new TypeError('Expected one open owner database connection');
  }
  const update = db.prepare(`
    UPDATE main.owner_passkey_credentials SET counter = :newCounter
    WHERE ${scopeMatch}
      AND typeof(issuer) = 'text' AND typeof(origin) = 'text'
      AND typeof(rp_id) = 'text' AND typeof(credential_id) = 'text'
      AND typeof(version) = 'text' AND version COLLATE BINARY = :credentialVersion
      AND typeof(active) = 'integer' AND active = 1
      AND typeof(counter) = 'integer' AND counter = :counter
      AND (SELECT count(*) FROM (
        SELECT 1 FROM main.owner_passkey_credentials WHERE ${scopeMatch} LIMIT 2
      )) = 1
  `);

  return function updateOwnerCounter(input) {
    if (arguments.length !== 1) return false;
    try {
      const { scope, credentialVersion, counter, newCounter } =
        fields(input, ['scope', 'credentialVersion', 'counter', 'newCounter']) ?? {};
      const binding = fields(scope, ['issuer', 'origin', 'rpID', 'credentialId']);
      if (!binding || typeof credentialVersion !== 'string' || !credentialVersion ||
          !credentialVersion.isWellFormed() || !isCounter(counter) || !isCounter(newCounter) ||
          (newCounter <= counter && (counter !== 0 || newCounter !== 0))) return false;

      const { issuer, origin, rpID, credentialId } = binding;
      const url = typeof origin === 'string' ? URL.parse(origin) : null;
      if (typeof issuer !== 'string' || !issuer.trim() || issuer.includes('\0') || !issuer.isWellFormed() ||
          url?.protocol !== 'https:' || url.origin !== origin ||
          typeof rpID !== 'string' || !/^[a-z0-9-]+(?:\.[a-z0-9-]+)*$/u.test(rpID) ||
          (url.hostname !== rpID && !url.hostname.endsWith('.' + rpID)) ||
          typeof credentialId !== 'string' || !/^[A-Za-z0-9_-]+$/u.test(credentialId) ||
          db.isTransaction !== false) return false;

      db.exec('BEGIN IMMEDIATE');
      try {
        const { changes } = update.run({
          ...binding, credentialVersion, counter: BigInt(counter), newCounter: BigInt(newCounter),
        });
        if (changes !== 1) return false;
        db.exec('COMMIT');
        return true;
      } finally {
        if (db.isTransaction) db.exec('ROLLBACK');
      }
    } catch {
      return false;
    }
  };
}
