import { spawnSync } from 'node:child_process';
import { constants, copyFileSync, mkdtempSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { isAbsolute, join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const assets = [
  'apps/local-hub/server.mjs',
  'apps/local-hub/runner-management.mjs',
  'apps/local-runner/protocol.mjs',
  'apps/local-hub/storage/store.mjs',
  'apps/local-hub/domain/workflow.mjs',
  'apps/local-hub/mcp/stdio-readonly.mjs',
  'apps/local-hub/mcp/stdio-readonly-session.mjs',
  'apps/local-hub/mcp/server.mjs',
  'apps/local-hub/mcp/events.mjs',
  'apps/local-hub/mcp/delegation-contract.mjs',
  'public/index.html',
  'public/management.html',
  'public/management.mjs',
  'public/app.mjs',
  'public/model.mjs',
  'public/style.css',
  // Mounted GitHub review HTML and its styles.
  'project-overview/review.html',
  'project-overview/styles.css',
  'project-overview/ui/progress.css',
  'project-overview/simulation/ui/lab.css',
  'project-overview/ui/github-review.css',
  // Request handler and read-only GitHub adapter dependencies.
  'project-overview/server.mjs',
  'project-overview/github-canary.mjs',
  'project-overview/adapters/github-readonly.mjs',
  'project-overview/domain/github-review.mjs',
  // Browser entry point and its review UI dependencies.
  'project-overview/review.mjs',
  'project-overview/ui/github-review.mjs',
  'project-overview/ui/navigation.mjs',
  'project-overview/ui/review-context.mjs',
  'project-overview/application/review-route.mjs',
  'project-overview/application/map-route.mjs',
  // Static imports shared by the handler and the review entry point.
  'project-overview/demo.mjs',
  'project-overview/adapters/synthetic.mjs',
  'project-overview/adapters/synthetic-ci.mjs',
  'project-overview/application/progress.mjs',
  'project-overview/domain/activity.mjs',
  'project-overview/domain/ci-evidence.mjs',
  'project-overview/simulation/fixtures.mjs',
  'project-overview/simulation/ui/lab.mjs',
  'project-overview/simulation/ui/labels.mjs',
  'project-overview/simulation/session.mjs',
  'project-overview/simulation/application.mjs',
  'project-overview/simulation/domain.mjs',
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

  const work = mkdtempSync(join(tmpdir(), 'hub-sea-build-'));
  try {
    const output = join(work, 'xpotato-hub.exe');
    const config = join(work, 'sea-config.json');
    writeFileSync(config, JSON.stringify({
      main: fileURLToPath(new URL('./launcher.cjs', import.meta.url)),
      output,
      execArgvExtension: 'none',
      assets: Object.fromEntries(assets.map(path => [path, join(repo, path)])),
    }), { flag: 'wx' });
    const result = spawnSync(process.execPath, ['--build-sea', config], { cwd: work, stdio: 'ignore' });
    if (result.status !== 0) throw new Error('SEA build failed. Check Node.js compatibility and source files.');
    copyFileSync(output, join(outputDir, 'xpotato-hub.exe'), constants.COPYFILE_EXCL);
    console.log('Created xpotato-hub.exe.');
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

try {
  build();
} catch (error) {
  console.error(error.code ? 'Build failed. Check the output directory, permissions, and existing executable.' : error.message);
  process.exitCode = 1;
}
