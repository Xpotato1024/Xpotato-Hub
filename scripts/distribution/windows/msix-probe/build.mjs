import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  constants, copyFileSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync,
  rmSync, statSync, writeFileSync,
} from 'node:fs';
import { isAbsolute, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

const manifest = readFileSync(new URL('AppxManifest.xml', import.meta.url), 'utf8');
const repo = fileURLToPath(new URL('../../../../', import.meta.url));

// Solid-color PNGs at the three dimensions required by the manifest.
const logos = {
  'Square44x44Logo.png': 'iVBORw0KGgoAAAANSUhEUgAAACwAAAAsCAYAAAAehFoBAAAAAXNSR0IArs4c6QAAAARnQU1BAACxjwv8YQUAAAAJcEhZcwAADsMAAA7DAcdvqGQAAABSSURBVFhH7c6hDQAhAMBAFmGf34T9JwD/vgkkJ85Udcxv7ZeMf7id4ZrhmuGa4ZrhmuGa4ZrhmuGa4ZrhmuGa4ZrhmuGa4ZrhmuGa4ZrhmuHaAb9zj/QvyKX8AAAAAElFTkSuQmCC',
  'StoreLogo.png': 'iVBORw0KGgoAAAANSUhEUgAAADIAAAAyCAYAAAAeP4ixAAAAAXNSR0IArs4c6QAAAARnQU1BAACxjwv8YQUAAAAJcEhZcwAADsMAAA7DAcdvqGQAAABaSURBVGhD7c8xEcAgAMBAjOCnTvCvAPYqCNwPv2TLmN/aLxj/cCsjNUZqjNQYqTFSY6TGSI2RGiM1RmqM1BipMVJjpMZIjZEaIzVGaozUGKkxUmOkxkiNkZoDzv2DbNSaST8AAAAASUVORK5CYII=',
  'Square150x150Logo.png': 'iVBORw0KGgoAAAANSUhEUgAAAJYAAACWCAYAAAA8AXHiAAAAAXNSR0IArs4c6QAAAARnQU1BAACxjwv8YQUAAAAJcEhZcwAADsMAAA7DAcdvqGQAAAGYSURBVHhe7dIhAQAgAMAwitCHJvRPAB7N3cTM9cdc+8Bv4w3wg7FIGIuEsUgYi4SxSBiLhLFIGIuEsUgYi4SxSBiLhLFIGIuEsUgYi4SxSBiLhLFIGIuEsUgYi4SxSBiLhLFIGIuEsUgYi4SxSBiLhLFIGIuEsUgYi4SxSBiLhLFIGIuEsUgYi4SxSBiLhLFIGIuEsUgYi4SxSBiLhLFIGIuEsUgYi4SxSBiLhLFIGIuEsUgYi4SxSBiLhLFIGIuEsUgYi4SxSBiLhLFIGIuEsUgYi4SxSBiLhLFIGIuEsUgYi4SxSBiLhLFIGIuEsUgYi4SxSBiLhLFIGIuEsUgYi4SxSBiLhLFIGIuEsUgYi4SxSBiLhLFIGIuEsUgYi4SxSBiLhLFIGIuEsUgYi4SxSBiLhLFIGIuEsUgYi4SxSBiLhLFIGIuEsUgYi4SxSBiLhLFIGIuEsUgYi4SxSBiLhLFIGIuEsUgYi4SxSBiLhLFIGIuEsUgYi4SxSBiLhLFIGIuEsUgYi4SxSBiLhLFIGIuEsUgYi8QFKYCfAKUMLisAAAAASUVORK5CYII=',
};

function checkPublisher(publisher) {
  if (!publisher || publisher !== publisher.trim() ||
      !/^[A-Za-z][A-Za-z0-9.]*=\S/u.test(publisher) || /[\u0000-\u001F]/u.test(publisher)) {
    throw new Error('PUBLISHER_REQUIRED: supply the approved, exact signing subject with --publisher.');
  }
}

function checkProbe(name, bytes, pin) {
  if (!/^[a-f0-9]{64}$/iu.test(pin ?? '')) {
    throw new Error(`SHA256_PIN_REQUIRED: ${name}`);
  }
  if (createHash('sha256').update(bytes).digest('hex') !== pin.toLowerCase()) {
    throw new Error(`SHA256_MISMATCH: ${name}`);
  }
  const pe = bytes.length >= 64 ? bytes.readUInt32LE(60) : 0;
  if (pe < 64 || pe + 26 > bytes.length || bytes.toString('ascii', 0, 2) !== 'MZ' ||
      bytes.readUInt32LE(pe) !== 0x4550 || bytes.readUInt16LE(pe + 4) !== 0x8664 ||
      (bytes.readUInt16LE(pe + 22) & 0x2002) !== 2 || bytes.readUInt16LE(pe + 24) !== 0x20b) {
    throw new Error(`X64_PE_REQUIRED: ${name}`);
  }
}

export function createProbeLayout({ publisher, hub, hubSha256, runner, runnerSha256 }) {
  checkPublisher(publisher);
  checkProbe('HubProbe.exe', hub, hubSha256);
  checkProbe('RunnerProbe.exe', runner, runnerSha256);
  if (hubSha256.toLowerCase() === runnerSha256.toLowerCase()) {
    throw new Error('DISTINCT_PROBES_REQUIRED: use the separate Hub and Runner builds.');
  }
  const publisherXml = publisher.replaceAll('&', '&amp;').replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;').replaceAll('"', '&quot;');
  return new Map([
    ['AppxManifest.xml', Buffer.from(manifest.replace('@PUBLISHER@', () => publisherXml))],
    ['HubProbe.exe', hub],
    ['RunnerProbe.exe', runner],
    ...Object.entries(logos).map(([name, base64]) => [name, Buffer.from(base64, 'base64')]),
  ]);
}

function findMakeAppx() {
  const programFiles = process.env['ProgramFiles(x86)'];
  if (process.platform !== 'win32' || !programFiles || !isAbsolute(programFiles)) return;
  const sdk = join(programFiles, 'Windows Kits', '10', 'bin');
  if (!statSync(sdk, { throwIfNoEntry: false })?.isDirectory()) return;
  const versions = readdirSync(sdk).filter(name => /^10\.0\.\d+\.\d+$/u.test(name))
    .sort((a, b) => b.localeCompare(a, 'en', { numeric: true }));
  for (const version of versions) {
    const tool = join(sdk, version, 'x64', 'MakeAppx.exe');
    if (statSync(tool, { throwIfNoEntry: false })?.isFile()) return tool;
  }
}

function inputPath(value, option) {
  if (!value || !isAbsolute(value)) throw new Error(`Absolute path required for --${option}.`);
  return realpathSync(value);
}

function main() {
  const { values } = parseArgs({
    options: Object.fromEntries(
      ['publisher', 'hub', 'hub-sha256', 'runner', 'runner-sha256', 'out-dir']
        .map(name => [name, { type: 'string' }]),
    ),
  });
  const makeAppx = findMakeAppx();
  if (!makeAppx) {
    throw new Error('WINDOWS_SDK_REQUIRED: Windows Kits\\10\\bin\\<version>\\x64\\MakeAppx.exe');
  }
  checkPublisher(values.publisher);
  const outputDir = inputPath(values['out-dir'], 'out-dir');
  const location = relative(realpathSync(repo), outputDir);
  if (!location || (!location.startsWith('..\\') && location !== '..' && !isAbsolute(location)) ||
      !statSync(outputDir).isDirectory()) {
    throw new Error('--out-dir must be an existing build directory outside the checkout.');
  }
  const layout = createProbeLayout({
    publisher: values.publisher,
    hub: readFileSync(inputPath(values.hub, 'hub')),
    hubSha256: values['hub-sha256'],
    runner: readFileSync(inputPath(values.runner, 'runner')),
    runnerSha256: values['runner-sha256'],
  });
  const packageName = 'xpotato-hub-runner-probe-x64.unsigned.msix';
  const output = join(outputDir, packageName);
  const workspace = mkdtempSync(join(outputDir, 'msix-probe-'));
  const stage = join(workspace, 'layout');
  const stagedPackage = join(workspace, packageName);
  try {
    mkdirSync(stage);
    for (const [name, bytes] of layout) {
      writeFileSync(join(stage, name), bytes, { flag: 'wx' });
    }
    const result = spawnSync(makeAppx, ['pack', '/d', stage, '/p', stagedPackage, '/h', 'SHA256', '/no'], {
      cwd: workspace,
      stdio: 'inherit',
      env: { ...process.env, TEMP: workspace, TMP: workspace },
    });
    if (result.error) throw result.error;
    if (result.status !== 0) throw new Error(`MakeAppx pack failed (${result.status ?? result.signal}).`);
    copyFileSync(stagedPackage, output, constants.COPYFILE_EXCL);
  } finally {
    rmSync(workspace, { recursive: true });
  }
  console.log(`Unsigned MSIX build artifact: ${output}`);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  try {
    main();
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
