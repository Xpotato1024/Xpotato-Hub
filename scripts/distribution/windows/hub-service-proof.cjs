'use strict';

const { spawnSync } = require('node:child_process');
const { createHash } = require('node:crypto');
const { lstatSync, readFileSync, readdirSync, realpathSync } = require('node:fs');
const { win32 } = require('node:path');
const { getAsset, isSea } = require('node:sea');

const installDirectory = 'C:\\Program Files\\Xpotato\\hub';
const hubImage = 'xpotato-hub.exe';
const verifierImage = 'VerifyHubService.exe';
const digestAsset = 'windows/VerifyHubService.sha256';

function verifierPath(execPath) {
  if (execPath !== win32.join(installDirectory, hubImage)) return undefined;
  return win32.join(installDirectory, verifierImage);
}

function hasCanonicalLayout(execPath, executable) {
  const directories = [];
  for (let directory = installDirectory; ; directory = win32.dirname(directory)) {
    directories.unshift(directory);
    if (directory === win32.dirname(directory)) break;
  }
  for (const directory of directories) {
    const stats = lstatSync(directory);
    if (!stats.isDirectory() || stats.isSymbolicLink() ||
        realpathSync.native(directory) !== directory) return false;
  }

  const names = readdirSync(installDirectory);
  for (const image of [execPath, executable]) {
    const name = win32.basename(image);
    const matches = names.filter(entry => entry.toLowerCase() === name.toLowerCase());
    if (matches.length !== 1 || matches[0] !== name) return false;
    const stats = lstatSync(image);
    if (!stats.isFile() || stats.isSymbolicLink() || stats.nlink !== 1 ||
        realpathSync.native(image) !== image) return false;
  }
  return true;
}

function parseDigest(asset) {
  if (typeof asset !== 'string') return undefined;
  const match = /^[0-9a-fA-F]{64}(?:\r?\n)?/u.exec(asset);
  return match?.[0] === asset ? asset.slice(0, 64).toLowerCase() : undefined;
}

function isVerifiedResult(result) {
  return result.error === undefined && result.status === 0 && result.signal === null &&
    Buffer.isBuffer(result.stdout) && result.stdout.equals(Buffer.from('verified')) &&
    Buffer.isBuffer(result.stderr) && result.stderr.length === 0;
}

// インストーラーが ACL を事前に検証し、検証器が OS 上のサービス実体を照合する。
function createHubServiceProof() {
  if (process.platform !== 'win32' || !isSea()) return undefined;
  const execPath = process.execPath;
  const executable = verifierPath(execPath);
  if (!executable) return undefined;

  let digest;
  try {
    digest = parseDigest(getAsset(digestAsset, 'utf8'));
  } catch {
    return undefined;
  }
  if (!digest) return undefined;

  function current() {
    try {
      if (!hasCanonicalLayout(execPath, executable) ||
          createHash('sha256').update(readFileSync(executable)).digest('hex') !== digest) return false;

      return isVerifiedResult(spawnSync(executable, [], {
        cwd: installDirectory,
        env: {},
        shell: false,
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
        timeout: 5000,
        maxBuffer: 1024,
      }));
    } catch {
      return false;
    }
  }

  return Object.freeze({ current: Object.freeze(current) });
}

module.exports = { createHubServiceProof, verifierPath, parseDigest, isVerifiedResult };
