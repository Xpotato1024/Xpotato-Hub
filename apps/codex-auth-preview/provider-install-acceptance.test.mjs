import assert from 'node:assert/strict';
import { basename, dirname, join, resolve } from 'node:path';
import { test } from 'node:test';
import { createProviderBootstrap } from '../local-runner/provider-bootstrap.mjs';
import { PROVIDER_RELEASE_CATALOG } from '../local-runner/provider-release-catalog.mjs';
import { createProviderSetupCoordinator } from './provider-setup-coordinator.mjs';

const providers = [
  {
    provider: 'codex', name: 'Codex', executable: 'codex.exe', algorithm: 'sha256',
    url: version => `https://github.com/openai/codex/releases/download/rust-v${version}/codex-x86_64-pc-windows-msvc.exe`,
    redirect: 'https://release-assets.githubusercontent.com/github-production-release-asset/1/00000000-0000-0000-0000-000000000001?fixture=1',
    digest: 'd65c836017bb06926ece2bd68dd9874b6873a580c653056210cf488b16520d6f',
  },
  {
    provider: 'google-antigravity', name: 'Antigravity', executable: 'agy.exe', algorithm: 'sha512',
    url: () => 'https://storage.googleapis.com/antigravity-public/antigravity-cli/1.5.25-4542227695927296/windows-x64/cli_windows_x64.exe',
    digest: 'b053f04d3aadfc714c3c1516a8586adac6f0fe1bddbae400730f3689b21e7807f018867a5cee5d53b2c91cde97a4345105f4da023b9d1af9cdfd926fdcb52679',
  },
  {
    provider: 'anthropic', name: 'Claude', executable: 'claude.exe', algorithm: 'sha256',
    url: version => `https://downloads.claude.ai/claude-code-releases/${version}/win32-x64/claude.exe`,
    digest: 'b805ab180d858544eee493a0ccdea0e706202a5875eec7972a70a15dc7b51a3a',
  },
];

function memoryFiles(root) {
  const entries = new Map();
  let nextInode = 0;
  function add(path, bytes = null) {
    if (entries.has(path)) throw Object.assign(new Error(path), { code: 'EEXIST' });
    const entry = { bytes, ino: ++nextInode };
    entries.set(path, entry);
    return entry;
  }
  function entryAt(path) {
    if (!entries.has(path)) throw Object.assign(new Error(path), { code: 'ENOENT' });
    return entries.get(path);
  }
  function stat(path, { bigint = false } = {}) {
    const { bytes, ino } = entryAt(path);
    const size = bytes?.length ?? 0;
    return {
      isDirectory: () => bytes === null, isFile: () => bytes !== null, nlink: 1,
      size: bigint ? BigInt(size) : size, dev: 1, ino, mtimeNs: 1n, ctimeNs: 1n,
    };
  }
  function names(path) {
    return [...entries.keys()].filter(child => dirname(child) === path).map(child => basename(child));
  }
  add(root);
  return {
    entries, names, stat,
    files: {
      async mkdir(path) { add(path); },
      async mkdtemp(prefix) {
        const path = prefix + nextInode;
        add(path);
        return path;
      },
      async lstat(path, options) { return stat(path, options); },
      async realpath(path) { entryAt(path); return path; },
      async readdir(path) { return names(path); },
      async open(path, mode) {
        const entry = mode === 'wx' ? add(path, Buffer.alloc(0)) : entryAt(path);
        return {
          async stat(options) { return stat(path, options); },
          async write(bytes, offset, length, position) {
            assert.equal(position, entry.bytes.length);
            entry.bytes = Buffer.concat([entry.bytes, bytes.subarray(offset, offset + length)]);
            return { bytesWritten: length };
          },
          async read(bytes, offset, length, position) {
            return { bytesRead: entry.bytes.copy(bytes, offset, position, position + length) };
          },
          async sync() { entry.synced = true; },
          async close() {},
        };
      },
      async unlink(path) { entryAt(path); entries.delete(path); },
      async rmdir(path) {
        assert.deepEqual(names(path), []);
        entryAt(path);
        entries.delete(path);
      },
    },
  };
}

function fixture(t, source, { expireAtPublication = false, corrupt = false } = {}) {
  const { provider, name, executable, algorithm, digest, redirect } = source;
  const release = PROVIDER_RELEASE_CATALOG.find(entry => entry.provider === provider);
  const url = source.url(release.version);
  assert.equal(release.url, url);
  assert.equal(release.algorithm, algorithm);
  const bytes = Buffer.from(name + ' inert CLI fixture');
  const userDataDirectory = resolve('fixture-provider-install-data');
  const identity = {
    runnerId: 'fixture-runner', endpointId: 'fixture-endpoint', profileId: 'fixture-profile',
    certificateFingerprint: 'AA:'.repeat(31) + 'AA', executionIdentity: 'S-1-5-21-1000',
    installMode: 'user', userDataDirectory,
  };
  const parent = join(userDataDirectory, 'provider-bootstrap', provider);
  const destination = join(parent, release.version);
  const executablePath = join(destination, executable);
  const { entries, names, stat, files } = memoryFiles(userDataDirectory);
  const downloads = [];
  const lookups = [];
  const publications = [];
  const probes = [];
  const scope = { ...identity, provider, version: release.version, digest: release.digest, operation: 'provider-setup' };
  const expiresAt = 2;
  let now = 1;
  let grant = scope;
  let publicationChecks = 0;

  const coordinator = createProviderSetupCoordinator({
    readRegisteredIdentity: () => identity,
    readExecutionContext: () => identity,
    evaluateGrant(request) {
      return now < expiresAt && grant !== null &&
        Object.keys(scope).every(field => request[field] === grant[field]);
    },
    readApprovedExecutable(request) {
      lookups.push(request);
      return null;
    },
    verifyExistingExecutable() { assert.fail('既存 CLI の検証は対象外'); },
    probeAccount({ signal, ...request }) {
      probes.push(request);
      assert.equal(signal.aborted, false);
      return 'auth-required';
    },
  }, {
    platform: 'win32', arch: 'x64', files,
    inspectPath(path, type, { optional } = {}) {
      if (optional && !entries.has(path)) return null;
      const metadata = stat(path, { bigint: true });
      assert.ok(metadata[type]());
      if (type === 'isFile' && basename(dirname(path)).startsWith('.stage-')) {
        publicationChecks++;
        if (expireAtPublication) now = expiresAt;
      }
      return metadata;
    },
    publish(stage, final) {
      publications.push(final);
      assert.equal(final, destination);
      assert.equal(dirname(stage), parent);
      assert.equal(entries.has(final), false);
      assert.ok(entries.has(join(parent, '.install-lock')));
      const file = entries.get(join(stage, executable));
      assert.ok(file.synced);
      entries.set(final, entries.get(stage));
      entries.set(executablePath, file);
      entries.delete(join(stage, executable));
      entries.delete(stage);
    },
    async fetch(requested, options) {
      downloads.push(requested);
      assert.equal(options.redirect, 'manual');
      assert.equal(options.credentials, 'omit');
      const expected = redirect ? [url, redirect] : [url];
      assert.equal(requested, expected[downloads.length - 1]);
      const response = redirect && requested === url
        ? new Response(null, { status: 302, headers: { location: redirect } })
        : new Response(corrupt ? Buffer.alloc(bytes.length) : bytes);
      return Object.defineProperty(response, 'url', { value: requested });
    },
    createBootstrap(options) {
      assert.equal(options.catalog, PROVIDER_RELEASE_CATALOG);
      // 取得経路・承認・計画には本番カタログを使い、実際の配置処理には
      // 架空バイト列のサイズと固定ハッシュを渡す。本番カタログは変更しない。
      return createProviderBootstrap({ ...options, catalog: [{ ...release, size: bytes.length, digest }] });
    },
  });
  t.after(() => coordinator.close());
  return {
    coordinator, release, scope, setGrant: value => { grant = value; },
    identity, bytes, entries, parent, names, destination, executablePath, downloads, lookups, publications, probes,
    downloadRoute: redirect ? [url, redirect] : [url],
    publicationChecks: () => publicationChecks,
  };
}

// プレビューのコーディネーターから Runner の取得・検証・配置までを通す。
// HTTP の所有者同意、実登録・承認原本、Windows の SID・ACL・実ファイル配置、
// 公式配布物の検証、配置済み実体の本番カタログによる再照合、CLI の起動・認証は未検証。
test('Windows x64 の固定版 CLI は公開時点で有効な承認がある場合に配置される', async t => {
  for (const source of providers) {
    const { provider, name, executable } = source;
    await t.test(name, async t => {
      await t.test('一致する承認で検証済みのバイト列を公開する', async t => {
        const f = fixture(t, source);
        const { cli, service } = await f.coordinator.resolve(provider);
        assert.equal(cli, 'missing');
        const { version, origin, size } = f.release;
        assert.deepEqual(service.plan(provider), {
          state: 'setup-plan', provider, version, origin, size, platform: 'win32', arch: 'x64', installMode: 'user',
        });
        assert.deepEqual(await service.setup(provider), { state: 'account-consent-required', provider, cli: 'installed' });
        assert.deepEqual(f.downloads, f.downloadRoute);
        assert.deepEqual(f.publications, [f.destination]);
        assert.equal(f.publicationChecks(), 1);
        assert.deepEqual(f.entries.get(f.executablePath).bytes, f.bytes);
        assert.deepEqual(f.names(f.parent), [version]);
        assert.deepEqual(f.names(f.destination), [executable]);
        assert.deepEqual(f.probes, [{ provider, executablePath: f.executablePath, identity: f.identity }]);
      });

      await t.test('版・ダイジェストが異なる承認と無承認では計画と配置を拒否する', async t => {
        const f = fixture(t, source);
        const { service } = await f.coordinator.resolve(provider);
        f.lookups.length = 0;
        for (const grant of [
          { ...f.scope, version: '0.0.0' },
          { ...f.scope, digest: '0'.repeat(f.scope.digest.length) },
          null,
        ]) {
          f.setGrant(grant);
          assert.equal(await f.coordinator.resolve(provider), undefined);
          assert.deepEqual(await service.setup(provider), { state: 'setup-denied', provider });
        }
        assert.deepEqual(f.lookups, []);
        assert.deepEqual(f.downloads, []);
        assert.deepEqual(f.publications, []);
        assert.deepEqual(f.probes, []);
        assert.equal(f.entries.has(f.parent), false);
      });

      for (const [label, options, state, publicationChecks] of [
        ['公開直前に期限切れとなった承認', { expireAtPublication: true }, 'setup-denied', 1],
        ['サイズが同じでハッシュが異なる配布物', { corrupt: true }, 'cli-unavailable', 0],
      ]) {
        await t.test(label + 'で公開せず、ステージとロックを片付ける', async t => {
          const f = fixture(t, source, options);
          const { service } = await f.coordinator.resolve(provider);
          assert.deepEqual(await service.setup(provider), { state, provider });
          assert.deepEqual(f.downloads, f.downloadRoute);
          assert.equal(f.publicationChecks(), publicationChecks);
          assert.deepEqual(f.publications, []);
          assert.deepEqual(f.probes, []);
          assert.equal(f.entries.has(f.executablePath), false);
          assert.deepEqual(f.names(f.parent), []);
        });
      }
    });
  }
});
