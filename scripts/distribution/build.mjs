import { spawnSync } from 'node:child_process';
import { constants, copyFileSync, mkdtempSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { isAbsolute, join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

import { browserAssets } from '../../project-overview/browser-assets.mjs';

export const hubAssets = [
  'apps/local-hub/server.mjs',
  'apps/local-hub/provider-launch-record.mjs',
  'apps/local-hub/provider-observation-inbox.mjs',
  'apps/local-hub/provider-codex-login.mjs',
  'apps/local-hub/correction-revision.mjs',
  'apps/local-hub/intake-cli.mjs',
  'apps/local-hub/intake-core.mjs',
  'apps/local-hub/intake-store.mjs',
  'apps/local-hub/registered-review-lifecycle.mjs',
  'apps/local-hub/registered-review-listener.mjs',
  'apps/local-hub/review-intake.mjs',
  'apps/local-hub/supervised-correction.mjs',
  'apps/review-acceptance-fixture/correction-queue.mjs',
  'apps/local-hub/runner-management.mjs',
  'apps/local-hub/owner-setup.mjs',
  'project-overview/ui/owner-setup.mjs',
  'apps/local-hub/owner-enrollment.mjs',
  'apps/local-hub/owner-webauthn.mjs',
  'apps/local-hub/schedule-management.mjs',
  'apps/local-hub/device-profiles.mjs',
  'apps/local-runner/protocol.mjs',
  'apps/local-runner/host-memory-task.mjs',
  'apps/local-runner/codex-app-server.mjs',
  'apps/local-runner/codex-device-login.mjs',
  'apps/local-runner/provider-codex-login-contract.mjs',
  'apps/local-runner/provider-release-catalog.mjs',
  'apps/local-runner/provider-observations.mjs',
  'apps/local-runner/provider-setup-grants.mjs',
  'apps/local-runner/workspace-paths.mjs',
  'apps/local-runner/provider-owner-binding-windows.mjs',
  'apps/local-runner/provider-owner-binding.mjs',
  'apps/local-runner/provider-grant-directory-policy.mjs',
  'apps/local-runner/provider-grant-directory-reader.mjs',
  'apps/local-runner/windows-file-access-mask.mjs',
  'apps/local-runner/document-review.mjs',
  'apps/local-runner/git-contract.mjs',
  'apps/local-runner/git-preflight.mjs',
  'apps/local-runner/transport.mjs',
  'apps/local-runner/schedule.mjs',
  'apps/local-runner/sqlite.mjs',
  'apps/local-runner/storage.mjs',
  'apps/local-runner/owner-passkey-store.mjs',
  'packages/hub-contracts/enrollment-snapshot.ts',
  'packages/hub-contracts/owner-bootstrap.mjs',
  'packages/hub-contracts/work-claim.ts',
  'apps/local-hub/storage/store.mjs',
  'apps/local-hub/domain/workflow.mjs',
  'apps/local-hub/mcp/stdio-readonly.mjs',
  'apps/local-hub/mcp/stdio-readonly-session.mjs',
  'apps/local-hub/mcp/server.mjs',
  'apps/local-hub/mcp/events.mjs',
  'apps/local-hub/mcp/delegation-contract.mjs',
  'public/management.html',
  'public/management.mjs',
  'public/schedules.html',
  'public/schedules.mjs',
  'public/model.mjs',
  'public/style.css',
  // Browser files shared by the project preview, management header and local review.
  'project-overview/browser-assets.mjs',
  ...Array.from(browserAssets.values(), ([filename]) => 'project-overview/' + filename),
  'project-overview/ui/provider-onboarding-status.mjs',
  'project-overview/ui/codex-login.mjs',
  // Local review request handler and its optional GitHub adapter.
  'project-overview/server.mjs',
  'project-overview/github-canary.mjs',
  'project-overview/adapters/github-readonly.mjs',
];

function build() {
  if (process.platform !== 'win32' || process.arch !== 'x64' || process.versions.node.split('.')[0] !== '26') {
    throw new Error('Use a compatible official Node.js 26 Windows x64 executable.');
  }
  const [directory, flag, verifierDir, ...extra] = process.argv.slice(2);
  if (!directory || extra.length || !isAbsolute(directory)) throw new Error('Provide an absolute output directory.');
  const repo = realpathSync(fileURLToPath(new URL('../../', import.meta.url)));
  const outputDir = realpathSync(directory);
  const fromRepo = relative(repo, outputDir);
  if (!fromRepo || (!isAbsolute(fromRepo) && fromRepo !== '..' && !fromRepo.startsWith(`..${sep}`))) {
    throw new Error('The output directory must be outside the repository.');
  }
  if (!statSync(outputDir).isDirectory()) throw new Error('The output directory must already exist.');

  const assets = Object.fromEntries(hubAssets.map(path => [path, join(repo, path)]));
  if (flag !== undefined) {
    if (flag !== '--passkey-verifier-dir' || !isAbsolute(verifierDir ?? '')) {
      throw new Error('Use --passkey-verifier-dir with the absolute staged bundle directory.');
    }
    for (const name of ['passkey-verifier.mjs', 'passkey-verifier-licenses.json', 'passkey-verifier-NOTICES.txt']) {
      const file = join(verifierDir, name);
      let stats;
      try {
        stats = statSync(file, { throwIfNoEntry: false });
      } catch (error) {
        throw new Error(`Cannot read staged passkey verifier asset ${name} (${error.code}).`);
      }
      if (!stats?.isFile() || stats.size === 0) {
        throw new Error(`Missing or empty staged passkey verifier asset: ${name}`);
      }
    }
    assets['apps/local-hub/vendor/passkey-verifier.mjs'] = join(verifierDir, 'passkey-verifier.mjs');
  }

  const work = mkdtempSync(join(tmpdir(), 'hub-sea-build-'));
  try {
    const output = join(work, 'xpotato-hub.exe');
    const config = join(work, 'sea-config.json');
    writeFileSync(config, JSON.stringify({
      main: fileURLToPath(new URL('./launcher.cjs', import.meta.url)),
      output,
      execArgvExtension: 'none',
      assets,
    }), { flag: 'wx' });
    const result = spawnSync(process.execPath, ['--build-sea', config], { cwd: work, stdio: 'ignore' });
    if (result.status !== 0) throw new Error('SEA build failed. Check Node.js compatibility and source files.');
    copyFileSync(output, join(outputDir, 'xpotato-hub.exe'), constants.COPYFILE_EXCL);
    console.log('Created xpotato-hub.exe.');
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

if (import.meta.main) {
  try {
    build();
  } catch (error) {
    console.error(error.code ? 'Build failed. Check the output directory, permissions, and existing executable.' : error.message);
    process.exitCode = 1;
  }
}
