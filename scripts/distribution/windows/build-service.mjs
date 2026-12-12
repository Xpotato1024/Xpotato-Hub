import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { constants, copyFileSync, lstatSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync } from 'node:fs';
import { isAbsolute, join, parse, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const sourceDirectory = fileURLToPath(new URL('.', import.meta.url));

export function buildHubService({ outputDirectory }) {
  if (process.platform !== 'win32' || process.arch !== 'x64') throw new Error('Windows x64 is required.');
  if (typeof outputDirectory !== 'string' || !isAbsolute(outputDirectory) || resolve(outputDirectory) !== outputDirectory) {
    throw new Error('An absolute, normalized output directory is required.');
  }
  // 途中の junction や symlink も許可しない。
  let current = parse(outputDirectory).root;
  for (const part of outputDirectory.slice(current.length).split(/[\\/]/).filter(Boolean)) {
    current = join(current, part);
    const item = lstatSync(current);
    if (item.isSymbolicLink() || !item.isDirectory()) throw new Error('Output path must contain only directories.');
  }
  if (realpathSync(outputDirectory).toLowerCase() !== outputDirectory.toLowerCase() || readdirSync(outputDirectory).length) {
    throw new Error('Output directory must be an empty, exact directory.');
  }
  const systemRoot = process.env.SystemRoot;
  if (!systemRoot || !isAbsolute(systemRoot)) throw new Error('Windows system directory is unavailable.');
  const compiler = join(systemRoot, 'Microsoft.NET', 'Framework64', 'v4.0.30319', 'csc.exe');
  const stage = mkdtempSync(join(outputDirectory, '.hub-service-build-'));
  const published = [];
  try {
    for (const name of ['HubService', 'VerifyHubService']) {
      const output = join(stage, `${name}.exe`);
      const result = spawnSync(compiler, [
        '/nologo', '/noconfig', '/target:exe', '/platform:x64', '/optimize+', '/debug-',
        '/codepage:65001', '/reference:System.dll', '/reference:System.Core.dll',
        '/reference:System.ServiceProcess.dll', `/out:${output}`, join(sourceDirectory, `${name}.cs`),
        ...(name === 'VerifyHubService' ? [join(sourceDirectory, 'ServiceLayout.cs')] : []),
      ], { cwd: stage, env: { ...process.env, TEMP: stage, TMP: stage }, timeout: 30000, windowsHide: true });
      if (result.error) throw result.error;
      if (result.status !== 0) throw new Error(`Compilation failed for ${name}: ${Buffer.concat([result.stdout, result.stderr]).toString()}`);
    }
    const digest = createHash('sha256').update(readFileSync(join(stage, 'VerifyHubService.exe'))).digest('hex');
    for (const name of ['HubService.exe', 'VerifyHubService.exe']) {
      const destination = join(outputDirectory, name);
      copyFileSync(join(stage, name), destination, constants.COPYFILE_EXCL);
      published.push(destination);
    }
    return { hubServicePath: published[0], verifyHubServicePath: published[1], verifyHubServiceSha256: digest };
  } finally {
    rmSync(stage, { recursive: true, force: true });
  }
}
