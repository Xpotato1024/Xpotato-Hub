import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { test } from 'node:test';
import { createProviderBootstrap } from './provider-bootstrap.mjs';

const userDataDirectory = resolve('fixture-user-data');
const bootstrapRoot = join(userDataDirectory, 'provider-bootstrap');
const origin = 'https://downloads.example.invalid';
const payload = Buffer.from('inert fixture bytes');
const targets = [
  ['codex', 'codex.exe', 'sha256'],
  ['google-antigravity', 'agy.exe', 'sha512'],
  ['anthropic', 'claude.exe', 'sha256'],
];
const catalog = targets.map(([provider, , algorithm]) => ({
  provider, version: '1.2.3', platform: 'win32', arch: 'x64', format: 'raw-exe',
  origin, url: `${origin}/${provider}/1.2.3`, size: payload.length, algorithm,
  digest: createHash(algorithm).update(payload).digest('hex'),
}));

function fsError(code) {
  throw Object.assign(new Error(code), { code });
}

function memoryFilesystem() {
  const directories = new Set([userDataDirectory]);
  const contents = new Map();
  const aliases = new Map();
  const renames = [];
  let nextStage = 0;
  const files = {
    async mkdir(path) {
      if (directories.has(path) || contents.has(path)) fsError('EEXIST');
      if (!directories.has(dirname(path))) fsError('ENOENT');
      directories.add(path);
    },
    async lstat(path) {
      if (directories.has(path)) return { isDirectory: () => true, isFile: () => false };
      if (!contents.has(path)) fsError('ENOENT');
      return { isDirectory: () => false, isFile: () => true, size: contents.get(path).length, nlink: 1 };
    },
    async realpath(path) { return aliases.get(path) ?? path; },
    async readdir(path) {
      return [...directories, ...contents.keys()]
        .filter((entry) => dirname(entry) === path).map((entry) => relative(path, entry));
    },
    async mkdtemp(prefix) {
      const directory = `${prefix}${++nextStage}`;
      await files.mkdir(directory);
      return directory;
    },
    async open(path, flag) {
      if (flag === 'wx') {
        if (contents.has(path)) fsError('EEXIST');
        if (!directories.has(dirname(path))) fsError('ENOENT');
        contents.set(path, Buffer.alloc(0));
        return {
          async write(buffer, offset, count, position) {
            assert.equal(position, contents.get(path).length);
            const bytesWritten = Math.min(count, 7);
            contents.set(path, Buffer.concat([contents.get(path), buffer.subarray(offset, offset + bytesWritten)]));
            return { bytesWritten };
          },
          async sync() {},
          async close() {},
        };
      }
      assert.equal(flag, 'r');
      return {
        stat: () => files.lstat(path),
        async read(buffer, offset, count, position) {
          return { bytesRead: contents.get(path).copy(buffer, offset, position, position + count) };
        },
        async close() {},
      };
    },
    async rename(stage, destination) {
      assert.equal(dirname(stage), dirname(destination));
      assert.ok(directories.has(join(dirname(stage), '.install-lock')));
      if (directories.has(destination)) fsError('EEXIST');
      directories.add(destination);
      for (const [path, bytes] of contents) {
        if (dirname(path) === stage) {
          contents.delete(path);
          contents.set(join(destination, relative(stage, path)), bytes);
        }
      }
      directories.delete(stage);
      renames.push(destination);
    },
    async unlink(path) { if (!contents.delete(path)) fsError('ENOENT'); },
    async rmdir(path) {
      assert.deepEqual(await files.readdir(path), []);
      if (!directories.delete(path)) fsError('ENOENT');
    },
  };
  return { files, contents, directories, aliases, renames };
}

function setup(options = {}) {
  const state = memoryFilesystem();
  const bootstrap = createProviderBootstrap({
    catalog, userDataDirectory, files: state.files, platform: 'win32', arch: 'x64', ...options,
  });
  return { ...state, ...bootstrap };
}

function response(url, body = payload, { redirected = false, ...init } = {}) {
  const result = new Response(body, init);
  Object.defineProperties(result, { url: { value: url }, redirected: { value: redirected } });
  return result;
}

function assertNoStaging(state) {
  assert.ok([...state.directories].every((path) => !path.includes(`${sep}.install-lock`) && !path.includes(`${sep}.stage-`)));
}

test('empty catalog, unlisted versions, unsupported targets and forged plans fail closed', async () => {
  const empty = createProviderBootstrap({ platform: 'win32', arch: 'x64' });
  assert.throws(() => empty.plan('codex', '1.2.3'), { code: 'PROVIDER_ARTIFACT_UNAVAILABLE' });
  assert.throws(() => setup({ arch: 'arm64' }).plan('codex', '1.2.3'), { code: 'PROVIDER_TARGET_UNSUPPORTED' });
  const state = setup();
  assert.throws(() => state.plan('codex', '9.9.9'), { code: 'PROVIDER_ARTIFACT_UNAVAILABLE' });
  const plan = state.plan('codex', '1.2.3');
  assert.ok(Object.isFrozen(plan));
  await assert.rejects(state.install({ ...plan }), { code: 'PROVIDER_PLAN_MISMATCH' });
  await assert.rejects(state.install(setup().plan('codex', '1.2.3')), { code: 'PROVIDER_PLAN_MISMATCH' });
  assert.deepEqual([...state.directories], [userDataDirectory]);
});

test('catalog rejects unpinned size, digest, version, format and HTTPS origin', () => {
  for (const invalid of [
    { size: 0 }, { size: 512 * 1024 * 1024 + 1 }, { digest: 'f'.repeat(63) },
    { version: '../1.2.3' }, { format: 'zip' }, { provider: '__proto__' },
  ]) {
    assert.throws(() => setup({ catalog: [{ ...catalog[0], ...invalid }] }), { code: 'PROVIDER_CATALOG_INVALID' });
  }
  assert.throws(() => setup({ catalog: [catalog[0], catalog[0]] }), { code: 'PROVIDER_CATALOG_INVALID' });
  for (const url of [
    'http://downloads.example.invalid/file', `${origin}.evil.invalid/file`,
    'https://user@downloads.example.invalid/file', `${origin}:444/file`, `${origin}/file?token=x`,
  ]) {
    assert.throws(() => setup({ catalog: [{ ...catalog[0], url }] }), { code: 'PROVIDER_ORIGIN_INVALID' });
  }
});

for (const [provider, executable] of targets) {
  test(`installs only selected ${provider} and reuses it without fetching`, async () => {
    const requests = [];
    const state = setup({ fetchArtifact: async (url, { signal, ...options }) => {
      assert.deepEqual(options, { redirect: 'error', credentials: 'omit', headers: { 'accept-encoding': 'identity' } });
      assert.ok(signal instanceof AbortSignal);
      requests.push(url);
      return response(url, payload, { headers: { 'content-length': String(payload.length) } });
    } });
    const plan = state.plan(provider, '1.2.3');
    const versionDirectory = join(bootstrapRoot, provider, '1.2.3');
    const executablePath = join(versionDirectory, executable);
    assert.deepEqual(await state.install(plan), { status: 'installed', executablePath });
    assert.deepEqual(await state.install(plan), { status: 'reused', executablePath });
    assert.deepEqual(state.renames, [versionDirectory]);
    assert.deepEqual([...state.contents], [[executablePath, payload]]);
    assert.deepEqual(requests, [`${origin}/${provider}/1.2.3`]);
    assertNoStaging(state);
  });
}

test('rejects redirects, wrong URLs, encoding, bad lengths and mismatched bytes before publish', async () => {
  const cases = [
    [url => response(url, null, { status: 302 }), 'PROVIDER_RESPONSE_INVALID'],
    [url => response(url, payload, { redirected: true }), 'PROVIDER_RESPONSE_INVALID'],
    [() => response(`${origin}/different`), 'PROVIDER_RESPONSE_INVALID'],
    [() => response('https://other.example.invalid/file'), 'PROVIDER_RESPONSE_INVALID'],
    [url => response(url, payload, { headers: { 'content-encoding': 'gzip' } }), 'PROVIDER_RESPONSE_INVALID'],
    [url => response(url, payload, { headers: { 'content-length': '1' } }), 'PROVIDER_RESPONSE_INVALID'],
    [url => response(url, Buffer.alloc(payload.length + 1)), 'PROVIDER_SIZE_MISMATCH'],
    [url => response(url, Buffer.alloc(payload.length - 1)), 'PROVIDER_SIZE_MISMATCH'],
    [url => response(url, Buffer.alloc(payload.length)), 'PROVIDER_DIGEST_MISMATCH'],
  ];
  for (const [fetchArtifact, code] of cases) {
    const state = setup({ fetchArtifact });
    await assert.rejects(state.install(state.plan('codex', '1.2.3')), { code });
    assert.equal(state.contents.size, 0);
    assert.deepEqual(state.renames, []);
    assertNoStaging(state);
  }
});

test('offline fixtures use the same pins and required signer, including on reuse', async () => {
  const entry = { ...catalog[0], signer: 'Fixture Publisher' };
  const missingVerifier = setup({ catalog: [entry] });
  await assert.rejects(missingVerifier.install(missingVerifier.plan('codex', '1.2.3'), { offlineBytes: payload }),
    { code: 'PROVIDER_SIGNER_UNVERIFIED' });
  let signerAccepted = false;
  const state = setup({ catalog: [entry], verifySigner(path, signer) {
    assert.deepEqual(state.contents.get(path), payload);
    assert.equal(signer, entry.signer);
    return signerAccepted;
  } });
  const plan = state.plan('codex', '1.2.3');
  await assert.rejects(state.install(plan), { code: 'PROVIDER_ARTIFACT_UNAVAILABLE' });
  await assert.rejects(state.install(plan, { offlineBytes: Buffer.alloc(payload.length) }), { code: 'PROVIDER_DIGEST_MISMATCH' });
  await assert.rejects(state.install(plan, { offlineBytes: payload }), { code: 'PROVIDER_SIGNER_UNVERIFIED' });
  signerAccepted = true;
  const { executablePath } = await state.install(plan, { offlineBytes: payload });
  assert.deepEqual(state.contents.get(executablePath), payload);
  signerAccepted = false;
  await assert.rejects(state.install(plan), { code: 'PROVIDER_SIGNER_UNVERIFIED' });
  assertNoStaging(state);
});

test('a concurrent install cannot publish and an interrupted download can retry', async () => {
  const entered = Promise.withResolvers();
  const controller = new AbortController();
  let calls = 0;
  const state = setup({ fetchArtifact(url) {
    if (++calls > 1) return response(url);
    entered.resolve();
    return response(url, new ReadableStream());
  } });
  const plan = state.plan('codex', '1.2.3');
  const interrupted = assert.rejects(state.install(plan, { signal: controller.signal }), { name: 'AbortError' });
  await entered.promise;
  await assert.rejects(state.install(plan), { code: 'PROVIDER_INSTALL_BUSY' });
  assert.deepEqual(state.renames, []);
  controller.abort();
  await interrupted;
  assertNoStaging(state);
  assert.equal((await state.install(plan)).status, 'installed');
  assert.equal(calls, 2);
});

test('failed publication cleans staging and retains a verified older version', async () => {
  const state = setup({ catalog: [...catalog, { ...catalog[0], version: '1.2.4', url: `${origin}/codex/1.2.4` }] });
  const older = state.plan('codex', '1.2.3');
  const newer = state.plan('codex', '1.2.4');
  const installed = await state.install(older, { offlineBytes: payload });
  state.files.rename = async () => fsError('EPERM');
  await assert.rejects(state.install(newer, { offlineBytes: payload }), { code: 'EPERM' });
  assert.deepEqual([...state.contents], [[installed.executablePath, payload]]);
  assert.equal((await state.install(older)).status, 'reused');
  assertNoStaging(state);
});

test('directory aliases, unexpected files and tampered installs are refused', async () => {
  const state = setup();
  const plan = state.plan('codex', '1.2.3');
  state.aliases.set(userDataDirectory, resolve('unapproved-root'));
  await assert.rejects(state.install(plan, { offlineBytes: payload }), { code: 'PROVIDER_DIRECTORY_UNSAFE' });
  assert.deepEqual([...state.directories], [userDataDirectory]);
  state.aliases.clear();
  const { executablePath } = await state.install(plan, { offlineBytes: payload });
  state.aliases.set(executablePath, resolve('unapproved-executable.exe'));
  await assert.rejects(state.install(plan), { code: 'PROVIDER_INSTALL_CONFLICT' });
  state.aliases.clear();
  const extraFile = join(dirname(executablePath), 'extra.dll');
  state.contents.set(extraFile, payload);
  await assert.rejects(state.install(plan), { code: 'PROVIDER_INSTALL_CONFLICT' });
  state.contents.delete(extraFile);
  state.contents.set(executablePath, Buffer.alloc(payload.length));
  await assert.rejects(state.install(plan, { offlineBytes: payload }), { code: 'PROVIDER_DIGEST_MISMATCH' });
  assert.equal(state.renames.length, 1);
  assertNoStaging(state);
});
