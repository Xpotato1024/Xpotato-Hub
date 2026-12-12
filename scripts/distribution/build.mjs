import { spawnSync } from 'node:child_process';
import { constants, copyFileSync, lstatSync, mkdirSync, mkdtempSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { isAbsolute, join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

import { browserAssets } from '../../project-overview/browser-assets.mjs';

import { checkedXdgCoreAssets } from './xdg-core-assets.mjs';
import { buildHubService } from './windows/build-service.mjs';

const assets = [
  'apps/local-hub/domain/assignment-advisor.mjs',
  'apps/local-hub/domain/delegated-execution-evidence.mjs',
  'apps/local-hub/domain/project-role-roster.mjs',
  ...checkedXdgCoreAssets(),
  'apps/local-hub/server.mjs',
  'apps/local-hub/task-history-request.mjs',
  'apps/local-hub/local-runtime.mjs',
  'apps/local-hub/trusted-review-ingress.mjs',
  'apps/local-hub/registered-review-lifecycle.mjs',
  'apps/local-runner/transport.mjs',
  'apps/local-runner/observation-transport.mjs',
  'apps/local-runner/fixed-git-observer.mjs',
  'apps/local-runner/observation-client.mjs',
  'apps/local-hub/domain/registered-runner-observation.mjs',
  'packages/hub-contracts/worker-observation.mjs',
  'packages/hub-contracts/worker-observation-receiver.mjs',
  'apps/local-hub/intake-cli.mjs',
  'apps/local-hub/intake-core.mjs',
  'apps/local-hub/intake-store.mjs',
  'apps/local-hub/orchestrator-intake.mjs',
  'apps/local-hub/intake-owner.mjs',
  'apps/local-hub/domain/intake-formalize-plan.mjs',
  'apps/local-hub/review-intake.mjs',
  'apps/local-hub/source-correction-result.mjs',
  'apps/local-hub/correction-revision.mjs',
  'apps/local-runner/correction-binding.mjs',
  'apps/local-hub/supervised-correction.mjs',
  'apps/local-runner/git-preflight.mjs',
  'apps/local-runner/source-correction.mjs',
  'apps/local-hub/domain/correction-queue.mjs',
  'apps/local-hub/runner-management.mjs',
  'apps/local-hub/ci-job-observation.mjs',
  'apps/local-hub/ci-observation-reader.mjs',
  'apps/local-hub/ci-repair-candidates-cli.mjs',
  'apps/local-hub/ci-repair-candidates-db.mjs',
  'apps/local-hub/schedule-management.mjs',
  'apps/local-hub/device-profiles.mjs',
  'apps/local-runner/protocol.mjs',
  'apps/local-runner/host-memory-task.mjs',
  'apps/local-runner/document-review.mjs',
  'apps/local-runner/git-contract.mjs',
  'apps/local-runner/schedule.mjs',
  'apps/local-runner/sqlite.mjs',
  'apps/local-runner/storage.mjs',
  'packages/hub-contracts/research-evidence-summary.mjs',
  'packages/hub-backup/index.mjs',
  'packages/hub-backup/inspect-cli.mjs',
  'packages/hub-contracts/work-claim.ts',
  'apps/local-hub/storage/store.mjs',
  'apps/local-hub/domain/workflow.mjs',
  'apps/local-hub/mcp/stdio-readonly.mjs',
  'apps/local-hub/mcp/stdio-readonly-session.mjs',
  'apps/local-hub/mcp/server.mjs',
  'apps/local-hub/mcp/headless-launcher.mjs',
  'apps/local-hub/mcp/fixed-git-host-authority.mjs',
  'apps/local-hub/mcp/assignment-readiness.mjs',
  'apps/local-hub/mcp/assignment-snapshot.mjs',
  'apps/local-hub/mcp/resident-brief-source.mjs',
  'apps/local-hub/domain/registered-runner-dispatch.mjs',
  'apps/local-hub/domain/registered-runner-handoff.mjs',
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
  // Local review request handler and its optional GitHub adapter.
  'project-overview/github-review-http.mjs',
  'project-overview/github-readers.mjs',
  'project-overview/github-canary.mjs',
  'project-overview/adapters/github-readonly.mjs',
];

function build() {
  if (process.platform !== 'win32' || process.arch !== 'x64' || process.versions.node.split('.')[0] !== '26') {
    throw new Error('Use a compatible official Node.js 26 Windows x64 executable.');
  }
  const [directory, ...extra] = process.argv.slice(2);
  if (!directory || extra.length || !isAbsolute(directory)) throw new Error('Provide an absolute output directory.');
  const repo = realpathSync(fileURLToPath(new URL('../../', import.meta.url)));
  const outputDir = realpathSync(directory);
  const fromRepo = relative(repo, outputDir);
  if (!fromRepo || (!isAbsolute(fromRepo) && fromRepo !== '..' && !fromRepo.startsWith(`..${sep}`))) {
    throw new Error('The output directory must be outside the repository.');
  }
  if (!statSync(outputDir).isDirectory()) throw new Error('The output directory must already exist.');

  const hubExecutable = join(outputDir, 'xpotato-hub.exe');
  if (lstatSync(hubExecutable, { throwIfNoEntry: false })) throw new Error('xpotato-hub.exe already exists.');
  const serviceDirectory = join(outputDir, 'hub-service-build');
  const work = mkdtempSync(join(tmpdir(), 'hub-sea-build-'));
  let serviceDirectoryCreated = false;
  let published = false;
  try {
    mkdirSync(serviceDirectory);
    serviceDirectoryCreated = true;
    const { verifyHubServiceSha256 } = buildHubService({ outputDirectory: serviceDirectory });
    const digestFile = join(work, 'VerifyHubService.sha256');
    writeFileSync(digestFile, verifyHubServiceSha256, { encoding: 'ascii', flag: 'wx' });
    const output = join(work, 'xpotato-hub.exe');
    const config = join(work, 'sea-config.json');
    writeFileSync(config, JSON.stringify({
      main: fileURLToPath(new URL('./launcher.cjs', import.meta.url)),
      output,
      execArgvExtension: 'none',
      assets: {
        ...Object.fromEntries(assets.map(path => [path, join(repo, path)])),
        'windows/VerifyHubService.sha256': digestFile,
        'windows/hub-service-proof.cjs': fileURLToPath(new URL('./windows/hub-service-proof.cjs', import.meta.url)),
      },
    }), { flag: 'wx' });
    const result = spawnSync(process.execPath, ['--build-sea', config], { cwd: work, stdio: 'ignore' });
    if (result.status !== 0) throw new Error('SEA build failed. Check Node.js compatibility and source files.');
    copyFileSync(output, hubExecutable, constants.COPYFILE_EXCL);
    published = true;
    console.log('Created xpotato-hub.exe.');
  } finally {
    try {
      if (serviceDirectoryCreated && !published) rmSync(serviceDirectory, { recursive: true, force: true });
    } finally {
      rmSync(work, { recursive: true, force: true });
    }
  }
}

try {
  build();
} catch (error) {
  console.error(error.code ? 'Build failed. Check the output directory, permissions, and existing executable.' : error.message);
  process.exitCode = 1;
}
