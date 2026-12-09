import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, realpathSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const repo = realpathSync(fileURLToPath(new URL('../../../', import.meta.url)));
const [output, ...extra] = process.argv.slice(2);
if (process.platform !== 'win32' || process.arch !== 'x64' || process.versions.node !== '26.14.0') {
  throw new Error('Use the verified official Node.js 26.14.0 Windows x64 ZIP.');
}
if (!isAbsolute(output ?? '') || extra.length) throw new Error('Provide an absolute output directory.');
const destination = realpathSync(output);
const fromRepo = relative(repo, destination);
if (!fromRepo || (!isAbsolute(fromRepo) && fromRepo !== '..' && !fromRepo.startsWith(`..${sep}`))) {
  throw new Error('The output directory must be outside the repository.');
}
if (!statSync(destination).isDirectory()) throw new Error('The output directory must already exist.');

const npm = join(dirname(process.execPath), 'node_modules', 'npm', 'bin', 'npm-cli.js');
if (!statSync(npm, { throwIfNoEntry: false })?.isFile()) {
  throw new Error('npm is missing from the verified Node.js ZIP.');
}

const work = mkdtempSync(join(tmpdir(), 'hub-passkey-stage-'));
try {
  const source = join(work, 'source');
  const generated = join(work, 'generated');
  mkdirSync(generated);
  for (const path of [
    'package.json',
    'package-lock.json',
    'apps/local-hub/owner-enrollment.mjs',
    'apps/local-hub/owner-webauthn.mjs',
    'apps/local-hub/passkey-verifier-source.mjs',
    'apps/local-runner/document-review.mjs',
    'apps/local-runner/git-contract.mjs',
    'apps/local-runner/owner-passkey-store.mjs',
    'apps/local-runner/protocol.mjs',
    'apps/local-runner/schedule.mjs',
    'apps/local-runner/sqlite.mjs',
    'apps/local-runner/storage.mjs',
    'packages/hub-contracts/enrollment-snapshot.ts',
    'packages/hub-contracts/owner-bootstrap.mjs',
    'packages/hub-contracts/work-claim.ts',
    'scripts/distribution/build-passkey-verifier.mjs',
    'scripts/distribution/check-passkey-verifier.mjs',
  ]) {
    const target = join(source, path);
    mkdirSync(dirname(target), { recursive: true });
    copyFileSync(join(repo, path), target);
  }
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) =>
    !/^(?:NODE_OPTIONS$|NODE_PATH$|ESBUILD_BINARY_PATH$|npm_config_)/iu.test(name)));
  function run(label, args) {
    const result = spawnSync(process.execPath, ['--no-global-search-paths', ...args], {
      cwd: source, env, stdio: 'inherit', windowsHide: true,
    });
    if (result.error) throw result.error;
    if (result.status !== 0) throw new Error(`${label} failed (${result.status ?? result.signal}).`);
  }
  run('Locked passkey dependencies', [npm, 'ci', '--ignore-scripts', '--no-audit', '--no-fund',
    '--include=dev', '--include=optional', '--cache', join(work, 'npm-cache'),
    '--userconfig', join(work, 'user.npmrc'), '--globalconfig', join(work, 'global.npmrc')]);
  run('Passkey verifier generation', ['scripts/distribution/build-passkey-verifier.mjs', generated]);
  run('Passkey verifier signature checks and owner audit', ['scripts/distribution/check-passkey-verifier.mjs',
    join(generated, 'passkey-verifier'), '--owner']);
  const bundled = join(destination, 'passkey-verifier');
  mkdirSync(bundled);
  try {
    for (const name of ['passkey-verifier.mjs', 'passkey-verifier-licenses.json', 'passkey-verifier-NOTICES.txt']) {
      copyFileSync(join(generated, 'passkey-verifier', name), join(bundled, name));
    }
  } catch (error) {
    rmSync(bundled, { recursive: true });
    throw error;
  }
} finally {
  rmSync(work, { recursive: true, force: true });
}
