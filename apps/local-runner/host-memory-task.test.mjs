import assert from 'node:assert/strict';
import test from 'node:test';
import { collectHostMemory, hostMemoryTask, isHostMemoryResult } from './host-memory-task.mjs';

const sample = { status: 'completed', collectedAtMs: 123, totalBytes: 4096, freeBytes: 1024 };
const readings = { now: () => 123, readTotal: () => 4096, readFree: () => 1024 };

test('declares the fixed task and collects an exact result from fixture readings', () => {
  assert.deepEqual(hostMemoryTask, {
    kind: 'host-memory',
    planRevision: 1,
    wireProfile: 'builtin-host-memory-v1',
  });
  assert.ok(Object.isFrozen(hostMemoryTask));
  assert.deepEqual(collectHostMemory(readings), sample);
  assert.ok(isHostMemoryResult(sample));
  assert.ok(isHostMemoryResult({ ...sample, freeBytes: 0 }));
  assert.ok(isHostMemoryResult({ ...sample, freeBytes: sample.totalBytes }));
});

test('rejects missing, unexpected, and accessor fields', () => {
  for (const field of Object.keys(sample)) {
    const { [field]: omitted, ...rest } = sample;
    assert.equal(isHostMemoryResult(rest), false, field);
  }
  for (const key of ['arguments', '__proto__', Symbol('extra')]) {
    for (const enumerable of [true, false]) {
      const value = Object.defineProperty({ ...sample }, key, { value: 1, enumerable });
      assert.equal(isHostMemoryResult(value), false);
    }
  }
  const accessor = Object.defineProperty({ ...sample }, 'freeBytes', {
    get() { assert.fail('validation must not invoke the getter'); },
  });
  assert.equal(isHostMemoryResult(accessor), false);
});

test('rejects invalid status and out-of-range or non-integer measurements', () => {
  const unsafe = Number.MAX_SAFE_INTEGER + 1;
  for (const [field, values] of Object.entries({
    status: ['failed', undefined],
    collectedAtMs: [0, -1, 1.5, unsafe, '123'],
    totalBytes: [0, -1, 1.5, unsafe, Infinity],
    freeBytes: [-1, 1.5, unsafe, NaN, sample.totalBytes + 1],
  })) {
    for (const value of values) {
      assert.equal(isHostMemoryResult({ ...sample, [field]: value }), false, field);
    }
  }
});

test('reports the same sanitized error for invalid readings and dependency exceptions', () => {
  const expected = { name: 'Error', message: 'Host memory collection failed' };
  for (const dependency of ['now', 'readTotal', 'readFree']) {
    for (const replacement of [
      () => 'private measurement',
      () => { throw new Error('private measurement'); },
    ]) {
      assert.throws(() => collectHostMemory({ ...readings, [dependency]: replacement }), expected);
    }
  }
});
