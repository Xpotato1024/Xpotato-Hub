import { spawnSync } from 'node:child_process';
import { lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const repository = realpathSync(fileURLToPath(new URL('../../', import.meta.url)));
const fixture = new Map([
  ['name', '"xpotato-hub-review-fixture"'],
  ['main', '"worker.mjs"'],
  ['compatibility_date', '"2025-04-01"'],
  ['workers_dev', 'false'],
  ['preview_urls', 'false'],
]);

export function validateFixtureConfig(source) {
  const missing = new Map(fixture);
  for (const [index, line] of source.split(/\r?\n/u).entries()) {
    if (/^[\t ]*(?:#.*)?$/u.test(line)) continue;
    const entry = /^[\t ]*([a-z_]+)[\t ]*=[\t ]*("[^"\r\n]*"|false)[\t ]*(?:#.*)?$/u.exec(line);
    if (!entry || missing.get(entry[1]) !== entry[2]) {
      throw new Error(`Fixture config violates the staging contract at line ${index + 1}`);
    }
    missing.delete(entry[1]);
  }
  if (missing.size) throw new Error(`Fixture config requires ${[...missing.keys()].join(', ')}`);
}

function readRegularFile(path) {
  if (!lstatSync(path).isFile()) throw new Error(`Expected a regular file at ${path}`);
  return readFileSync(path);
}

function resolveWrangler(entry) {
  const executable = realpathSync(resolve(entry));
  const packageRoot = dirname(dirname(executable));
  const manifest = JSON.parse(readRegularFile(join(packageRoot, 'package.json')));
  const version = /^(\d+)\.\d+\.\d+(?:\+[\w.-]+)?$/u.exec(manifest.version);
  if (manifest.name !== 'wrangler' || !version || Number(version[1]) < 4 ||
      manifest.bin?.wrangler !== './bin/wrangler.js' && manifest.bin?.wrangler !== 'bin/wrangler.js' ||
      executable !== join(packageRoot, 'bin', 'wrangler.js')) {
    throw new Error('Supply bin/wrangler.js from an installed stable Wrangler 4 or newer package');
  }
  return executable;
}

function buildEnvironment(workspace) {
  const environment = {
    CI: 'true',
    WRANGLER_SEND_METRICS: 'false',
    CLOUDFLARE_LOAD_DEV_VARS_FROM_DOT_ENV: 'false',
    HOME: workspace,
    USERPROFILE: workspace,
    XDG_CONFIG_HOME: workspace,
    XDG_CACHE_HOME: workspace,
    APPDATA: workspace,
    LOCALAPPDATA: workspace,
    TEMP: workspace,
    TMP: workspace,
    TMPDIR: workspace,
  };
  if (process.platform === 'win32') {
    environment.SystemRoot = process.env.SystemRoot;
    environment.WINDIR = process.env.WINDIR;
  }
  return environment;
}

function preflight([configArgument, wranglerArgument, outputArgument, ...extra]) {
  if (!configArgument || !wranglerArgument || !outputArgument || extra.length) {
    throw new Error('Usage: node scripts/cloudflare/staging-preflight.mjs <fixture/wrangler.toml> <installed Wrangler bin/wrangler.js> <new output directory>');
  }

  const configPath = resolve(configArgument);
  const fixtureDirectory = resolve(repository, 'apps', 'review-worker');
  if (configPath !== join(fixtureDirectory, 'wrangler.toml') ||
      realpathSync(fixtureDirectory) !== fixtureDirectory) {
    throw new Error('Supply the local Worker fixture wrangler.toml from this checkout');
  }
  const config = readRegularFile(configPath);
  validateFixtureConfig(config.toString('utf8'));
  const worker = readRegularFile(join(fixtureDirectory, 'worker.mjs'));
  const executable = resolveWrangler(wranglerArgument);

  const requestedOutput = resolve(outputArgument);
  const output = join(realpathSync(dirname(requestedOutput)), basename(requestedOutput));
  mkdirSync(output);
  let published = false;
  try {
    const workspace = mkdtempSync(join(output, '.build-'));
    try {
      writeFileSync(join(workspace, 'wrangler.toml'), config);
      writeFileSync(join(workspace, 'worker.mjs'), worker);
      const bundle = join(workspace, 'bundle');
      const result = spawnSync(process.execPath, [
        executable, 'deploy', '--config', join(workspace, 'wrangler.toml'),
        '--dry-run', '--outdir', bundle,
      ], {
        cwd: workspace,
        env: buildEnvironment(workspace),
        stdio: 'inherit',
        timeout: 120_000,
      });
      if (result.error) throw result.error;
      if (result.status !== 0) throw new Error(`Wrangler dry run failed (${result.signal ?? result.status})`);
      if (readRegularFile(join(bundle, 'worker.js')).length === 0) {
        throw new Error('Wrangler produced an empty Worker bundle');
      }
      renameSync(bundle, join(output, 'bundle'));
    } finally {
      rmSync(workspace, { recursive: true, force: true });
    }
    published = true;
    console.log(`Dry-run candidate: ${join(output, 'bundle', 'worker.js')}`);
  } finally {
    if (!published) rmSync(output, { recursive: true, force: true });
  }
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    preflight(process.argv.slice(2));
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
