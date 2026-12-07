import { validId } from './protocol.mjs';

export const ownerBindingFilename = 'provider-owner-binding.json';
export const maxOwnerBindingBytes = 4_096;
const fields = ['schemaVersion', 'runnerId', 'endpointId', 'profileId'];
const targetId = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,99}$/u;

// v1 selects a single Runner / endpoint / profile tuple. The caller must
// resolve it against trusted enrollment and independently authorize use.
export function parseProviderOwnerBinding(bytes) {
  if (!Buffer.isBuffer(bytes) || bytes.length === 0 || bytes.length > maxOwnerBindingBytes) return null;
  try {
    const source = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
    const binding = JSON.parse(source);
    if (binding === null || typeof binding !== 'object' || Array.isArray(binding) ||
        Object.keys(binding).length !== fields.length || !fields.every(field => Object.hasOwn(binding, field)) ||
        binding.schemaVersion !== 1 || !validId(binding.runnerId) ||
        ![binding.endpointId, binding.profileId].every(id =>
          typeof id === 'string' && id.trim() === id && targetId.test(id))) return null;

    // All accepted values are scalars. Count separators outside JSON string
    // tokens to reject repeated keys, including differently escaped spellings.
    const separators = source.replace(/"(?:[^"\\]|\\[\s\S])*"/gu, '').split(':').length - 1;
    return separators === fields.length ? Object.freeze(binding) : null;
  } catch {
    return null;
  }
}
