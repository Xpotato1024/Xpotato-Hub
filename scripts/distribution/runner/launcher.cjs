'use strict';
const { mkdtempSync, rmSync, writeFileSync } = require('node:fs');
const { createRequire } = require('node:module');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { getAsset, getAssetKeys, isSea } = require('node:sea');

function main(args) {
  if (!isSea()) throw new Error('Run the built Windows executable.');
  if (args.length === 0 || args[0] === '--help') {
    console.log('Usage: xpotato-runner.exe <absolute Runner config JSON> <fingerprint|join|status|run|watch>');
    console.log('  xpotato-runner.exe <absolute Runner config JSON> workspace-config');
    console.log('  xpotato-runner.exe <absolute Runner config JSON> workspace-inventory <attempt UUID>');
    console.log('  join reads the invitation from stdin. run handles one assignment. watch polls in the foreground.');
    return;
  }

  const work = mkdtempSync(join(tmpdir(), 'runner-sea-run-'));
  try {
    // The build supplies flat filenames from its fixed source allowlist.
    for (const name of getAssetKeys()) {
      writeFileSync(join(work, name), Buffer.from(getAsset(name)), { flag: 'wx' });
    }
    const entry = join(work, 'cli.mjs');
    // The CLI reads the original argv, stdin and environment. Its static imports
    // load synchronously, so the embedded sources can be removed after startup.
    createRequire(entry)(entry).runDefaultRunnerCli();
  } finally {
    try {
      rmSync(work, { recursive: true, force: true });
    } catch (error) {
      throw new Error(`Could not remove the unpacked Runner sources: ${work}`, { cause: error });
    }
  }
}

try {
  main(process.argv.slice(2));
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
