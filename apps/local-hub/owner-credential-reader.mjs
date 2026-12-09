import { DatabaseSync } from 'node:sqlite';

const scopeKeys = ['issuer', 'origin', 'rpID', 'credentialId'];

function credentialScope(scope) {
  if (scope === null || typeof scope !== 'object') return;
  const prototype = Object.getPrototypeOf(scope);
  if (prototype !== Object.prototype && prototype !== null) return;

  const fields = Object.getOwnPropertyDescriptors(scope);
  if (Reflect.ownKeys(fields).length !== scopeKeys.length ||
      !scopeKeys.every(key => Object.hasOwn(fields, key) && Object.hasOwn(fields[key], 'value'))) return;

  const issuer = fields.issuer.value;
  const origin = fields.origin.value;
  const rpID = fields.rpID.value;
  const credentialId = fields.credentialId.value;
  if (typeof issuer !== 'string' || !issuer.trim() || issuer.includes('\0') ||
      typeof origin !== 'string' || typeof rpID !== 'string' || !/^[a-z0-9-]+(?:\.[a-z0-9-]+)*$/u.test(rpID) ||
      typeof credentialId !== 'string' || !/^[A-Za-z0-9_-]+$/u.test(credentialId)) return;

  const url = URL.parse(origin);
  if (url?.protocol !== 'https:' || url.origin !== origin ||
      (url.hostname !== rpID && !url.hostname.endsWith('.' + rpID))) return;
  return { issuer, origin, rpID, credentialId };
}

// In #122, createOwnerPasskeyStore initializes under BEGIN IMMEDIATE, and its
// read shares the challenge and Runner admission query with consume. This
// lookup reads only the credential table on the supplied owner DB handle.
export function createOwnerCredentialReader(db) {
  if (arguments.length !== 1 || !(db instanceof DatabaseSync)) {
    throw new TypeError('Expected one open owner database connection');
  }

  const select = db.prepare(`
    SELECT active, version, public_key AS publicKey, counter
    FROM main.owner_passkey_credentials
    WHERE issuer COLLATE BINARY = :issuer AND origin COLLATE BINARY = :origin
      AND rp_id COLLATE BINARY = :rpID AND credential_id COLLATE BINARY = :credentialId
    LIMIT 2
  `);
  select.setReadBigInts(true);

  return function readOwnerCredential(scope) {
    if (arguments.length !== 1) return;
    const binding = credentialScope(scope);
    if (!binding) return;

    const rows = select.all(binding);
    if (rows.length !== 1) return;
    const { active, version, publicKey, counter } = rows[0];
    if (active !== 1n || typeof version !== 'string' || !version ||
        !(publicKey instanceof Uint8Array) || publicKey.byteLength === 0 ||
        typeof counter !== 'bigint' || counter < 0n || counter > 0xffffffffn) return;

    return Object.freeze({
      id: binding.credentialId,
      version,
      get publicKey() {
        return new Uint8Array(publicKey);
      },
      counter: Number(counter),
    });
  };
}
