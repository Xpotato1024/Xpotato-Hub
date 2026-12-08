import assert from 'node:assert/strict';
import test from 'node:test';
import { normalizeWindowsFileAccessMask as normalize } from './windows-file-access-mask.mjs';

test('maps the four Win32 file and directory generic rights', () => {
  assert.equal(normalize(0x80000000), 0x00120089);
  assert.equal(normalize(-0x80000000), 0x00120089);
  assert.equal(normalize(0x40000000), 0x00120116);
  assert.equal(normalize(0x20000000), 0x001200a0);
  assert.equal(normalize(0x10000000), 0x001f01ff);
});

test('preserves concrete rights and combines generic rights even in signed masks', () => {
  for (const mask of [0x2, 0x40, 0x10000, 0x40000, 0x80000, 0x001f01ff]) {
    assert.equal(normalize(mask), mask);
  }
  assert.equal(normalize(0xa0000000), 0x001200a9);
  assert.equal(normalize(0xa0000000 | 0), 0x001200a9);
  assert.equal(normalize(0xa00d0040), 0x001f00e9); // DELETE, WRITE_DAC, WRITE_OWNER, FILE_DELETE_CHILD
  assert.equal(normalize(0xf0010040), 0x001f01ff);
});

test('rejects zero, non-DWORD inputs and any unsupported bit before mapping', () => {
  for (const mask of [0, -0x80000001, 0x100120089, 1.5, NaN, Infinity, '2', 2n, null, undefined,
    0x200, 0x01000000, 0x02000000, 0x10000200, 0x12000000, 0x81000000 | 0, 0xffffffff]) {
    assert.equal(normalize(mask), null, String(mask));
  }
});
