import { spawnSync } from 'node:child_process';
import { constants, copyFileSync, mkdtempSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { isAbsolute, join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

// Static import closure of apps/local-runner/cli.mjs at the packaging base.
const modules = ['cli', 'runner', 'transport', 'sqlite', 'protocol', 'watch', 'document-review'];
const artifact = 'xpotato-runner.exe';

function build() {
  if (process.platform !== 'win32' || process.arch !== 'x64' || process.versions.node.split('.')[0] !== '26') {
    throw new Error('Use an official Node.js 26 Windows x64 executable with --build-sea.');
  }
  const [directory, ...extra] = process.argv.slice(2);
  if (!directory || extra.length || !isAbsolute(directory)) throw new Error('Provide an absolute output directory.');
  const repo = realpathSync(fileURLToPath(new URL('../../../', import.meta.url)));
  const outputDir = realpathSync(directory);
  const fromRepo = relative(repo, outputDir);
  if (!fromRepo || (!isAbsolute(fromRepo) && fromRepo !== '..' && !fromRepo.startsWith(`..${sep}`))) {
    throw new Error('The output directory must be outside the repository.');
  }
  if (!statSync(outputDir).isDirectory()) throw new Error('The output directory must already exist.');

  const work = mkdtempSync(join(tmpdir(), 'runner-sea-build-'));
  try {
    const output = join(work, artifact);
    const config = join(work, 'sea-config.json');
    writeFileSync(config, JSON.stringify({
      main: fileURLToPath(new URL('./launcher.cjs', import.meta.url)),
      output,
      execArgvExtension: 'none',
      assets: Object.fromEntries(modules.map(name => [`${name}.mjs`, join(repo, 'apps', 'local-runner', `${name}.mjs`)])),
    }), { flag: 'wx' });
    const result = spawnSync(process.execPath, ['--build-sea', config], { cwd: work, stdio: 'inherit' });
    if (result.error) throw result.error;
    if (result.status !== 0) throw new Error('Runner SEA build failed. See the Node.js output above.');
    copyFileSync(output, join(outputDir, artifact), constants.COPYFILE_EXCL);
    console.log(`Created ${artifact}.`);
  } finally {
    try {
      rmSync(work, { recursive: true, force: true });
    } catch (error) {
      throw new Error(`Could not remove the Runner SEA build directory: ${work}`, { cause: error });
    }
  }
}

try {
  build();
} catch (error) {
  console.error(error.code === 'EEXIST' ? `${artifact} already exists in the output directory.` : error.message);
  process.exitCode = 1;
}
