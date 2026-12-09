import { freemem, totalmem } from 'node:os';

export const hostMemoryTask = Object.freeze({
  kind: 'host-memory',
  planRevision: 1,
  wireProfile: 'builtin-host-memory-v1',
});

const resultFields = ['status', 'collectedAtMs', 'totalBytes', 'freeBytes'];

export function isHostMemoryResult(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    return false;
  }
  const descriptors = Object.getOwnPropertyDescriptors(value);
  if (Reflect.ownKeys(descriptors).length !== resultFields.length ||
      !resultFields.every((field) =>
        Object.hasOwn(descriptors, field) && Object.hasOwn(descriptors[field], 'value'))) {
    return false;
  }
  const { status, collectedAtMs, totalBytes, freeBytes } = descriptors;
  return status.value === 'completed' &&
    Number.isSafeInteger(collectedAtMs.value) && collectedAtMs.value > 0 &&
    Number.isSafeInteger(totalBytes.value) && totalBytes.value > 0 &&
    Number.isSafeInteger(freeBytes.value) && freeBytes.value >= 0 &&
    freeBytes.value <= totalBytes.value;
}

export function collectHostMemory(dependencies = {}) {
  let result;
  try {
    const { readTotal = totalmem, readFree = freemem, now = Date.now } = dependencies;
    result = {
      status: 'completed',
      totalBytes: readTotal(),
      freeBytes: readFree(),
      collectedAtMs: now(),
    };
  } catch {
    throw new Error('Host memory collection failed');
  }
  if (!isHostMemoryResult(result)) {
    throw new Error('Host memory collection failed');
  }
  return result;
}
