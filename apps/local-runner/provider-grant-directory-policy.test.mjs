import assert from 'node:assert/strict';
import { test } from 'node:test';
import { verifyProviderGrantDirectoryPolicy as verify } from './provider-grant-directory-policy.mjs';

const owner = 'S-1-5-21-101-102-103-1001';
const otherUser = 'S-1-5-21-101-102-103-1002';
const system = 'S-1-5-18';
const administrators = 'S-1-5-32-544';
const users = 'S-1-5-32-545';
const everyone = 'S-1-1-0';
const policy = {
  protectedDirectory: 'C:\\Fixture\\Approvals',
  expectedOwnerSid: owner,
  trustedSids: [system, administrators],
};

const allow = (sid, mask, flags = 0) => ({ type: 'allow', sid, mask, flags });
const entry = (path, ownerSid, daclProtected, aces, kind = 'directory') => ({
  path, kind, ownerSid, daclProtected, aces, reparsePoint: false, daclCanonical: true,
});

function fixture() {
  return {
    fixedLocalVolume: true,
    entries: [
      entry('C:\\', system, false, [allow(system, 0x001f01ff, 0x03), allow(users, 0x001200a9)]),
      entry('C:\\Fixture', administrators, false, [allow(system, 0x001f01ff, 0x13), allow(users, 0x20)]),
      entry(policy.protectedDirectory, owner, true, [allow(owner, 0x001f01ff, 0x03)]),
      entry('C:\\Fixture\\Approvals\\provider-setup-grants.json', owner, true,
        [allow(owner, 0x001f01ff), allow(otherUser, 0x00120089)], 'file'),
    ],
  };
}

test('accepts the complete fixed local path with pinned ownership and only trusted writers', () => {
  assert.equal(verify(policy, fixture()), true);
});

test('requires the expected owner on the directory and file, and a trusted owner on every ancestor', () => {
  for (const index of [2, 3]) {
    const snapshot = fixture();
    snapshot.entries[index].ownerSid = system;
    assert.equal(verify(policy, snapshot), false);
  }
  for (const index of [0, 1]) {
    const snapshot = fixture();
    snapshot.entries[index].ownerSid = otherUser;
    assert.equal(verify(policy, snapshot), false);
  }
  assert.equal(verify({ ...policy, trustedSids: [administrators] }, fixture()), false);
  for (const sid of [everyone, users, 'S-1-5-11', 'S-1-3-0', 'S-1-3-4', 'BUILTIN\\Administrators']) {
    assert.equal(verify({ ...policy, trustedSids: [...policy.trustedSids, sid] }, fixture()), false, sid);
    assert.equal(verify({ ...policy, expectedOwnerSid: sid }, fixture()), false, sid);
  }
});

test('rejects outside writes, deletion and ACL or owner changes throughout the path', () => {
  const changes = [
    0x2, 0x4, 0x10, 0x40, 0x100, // write data, append, write EA, delete child, write attributes
    0x10000, 0x40000, 0x80000, // DELETE, WRITE_DAC, WRITE_OWNER
  ];
  for (const index of [0, 1, 2, 3]) {
    for (const mask of changes) {
      const snapshot = fixture();
      snapshot.entries[index].aces.push(allow(otherUser, mask | 0x1));
      assert.equal(verify(policy, snapshot), false, `entry ${index}, mask ${mask}`);
    }
  }

  const snapshot = fixture();
  snapshot.entries[1].aces.unshift({ type: 'deny', sid: everyone, mask: 0x40, flags: 0 });
  assert.equal(verify(policy, snapshot), true);
  snapshot.entries[1].aces.push(allow(otherUser, 0x40));
  assert.equal(verify(policy, snapshot), false);
});

test('requires protected explicit ACLs on both grant entries and checks inherited ancestor rules', () => {
  for (const index of [2, 3]) {
    const unprotected = fixture();
    unprotected.entries[index].daclProtected = false;
    assert.equal(verify(policy, unprotected), false);

    const inherited = fixture();
    inherited.entries[index].aces[0].flags |= 0x10;
    assert.equal(verify(policy, inherited), false);
  }
  for (const flags of [0x10, 0x09]) {
    const snapshot = fixture();
    snapshot.entries[1].aces.push(allow(otherUser, 0x40, flags));
    assert.equal(verify(policy, snapshot), false);
  }
});

test('rejects missing, mismatched or reparse entries anywhere along the path', () => {
  for (const index of [0, 1, 2, 3]) {
    const missing = fixture();
    missing.entries.splice(index, 1);
    assert.equal(verify(policy, missing), false);

    for (const reparsePoint of [true, undefined]) {
      const snapshot = fixture();
      snapshot.entries[index].reparsePoint = reparsePoint;
      assert.equal(verify(policy, snapshot), false);
    }
  }
  const snapshot = fixture();
  [snapshot.entries[0], snapshot.entries[1]] = [snapshot.entries[1], snapshot.entries[0]];
  assert.equal(verify(policy, snapshot), false);

  const wrongFile = fixture();
  wrongFile.entries[3].path += '.old';
  assert.equal(verify(policy, wrongFile), false);
  const wrongKind = fixture();
  wrongKind.entries[3].kind = 'directory';
  assert.equal(verify(policy, wrongKind), false);
  for (const protectedDirectory of ['C:\\', 'C:\\Fixture\\..\\Approvals', '\\\\server\\share\\Approvals',
    'C:\\Fixture\\Approvals.', 'C:\\Fixture\\NUL', 'C:\\Fixture\\Approvals:stream']) {
    assert.equal(verify({ ...policy, protectedDirectory }, fixture()), false, protectedDirectory);
  }
  assert.equal(verify(policy, { ...fixture(), fixedLocalVolume: false }), false);
});

test('rejects incomplete ACLs and unsupported ACEs, including for trusted principals', () => {
  for (const aces of [null, [], undefined, 'Owner: FullControl', new Array(1)]) {
    const snapshot = fixture();
    snapshot.entries[2].aces = aces;
    assert.equal(verify(policy, snapshot), false);
  }
  for (const daclCanonical of [false, undefined]) {
    const snapshot = fixture();
    snapshot.entries[1].daclCanonical = daclCanonical;
    assert.equal(verify(policy, snapshot), false);
  }
  for (const patch of [
    { type: 'callback' }, { type: 'object-allow' }, { sid: 'UNKNOWN' }, { mask: 'Read' },
    { mask: 0x80000000 }, { mask: 0x40000000 }, { mask: 0x02000000 }, { mask: -1 },
    { mask: 0x200 }, { flags: 0x20 }, { flags: 0x08 }, { condition: 'unknown' },
  ]) {
    const snapshot = fixture();
    Object.assign(snapshot.entries[2].aces[0], patch);
    assert.equal(verify(policy, snapshot), false, JSON.stringify(patch));
  }
  assert.equal(verify(policy, {}), false);
  assert.equal(verify(undefined, fixture()), false);
});
