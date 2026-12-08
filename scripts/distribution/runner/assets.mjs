import { readFileSync } from 'node:fs';
import { isBuiltin } from 'node:module';
import { posix } from 'node:path';
import vm from 'node:vm';

// Keep the two source directories and their relative imports intact.
export const runnerAssets = [
  'cli.mjs', 'runner.mjs', 'transport.mjs', 'sqlite.mjs', 'protocol.mjs',
  'watch.mjs', 'document-review.mjs', 'git-preflight.mjs', 'git-contract.mjs',
  'workspace-inventory.mjs', 'workspace-paths.mjs', 'workspace-allocation.mjs', 'registered-correction.mjs',
  'codex-app-server.mjs', 'codex-device-login.mjs', 'provider-codex-login.mjs',
  'provider-codex-login-contract.mjs', 'provider-release-catalog.mjs', 'provider-windows-execution.mjs',
].map(name => 'local-runner/' + name).concat('local-hub/supervised-correction.mjs');

export const runnerSource = new URL('../../../apps/', import.meta.url);

export function verifyRunnerAssets(assets = runnerAssets) {
  const pending = ['local-runner/cli.mjs'];
  const visited = new Set();
  for (const name of pending) {
    if (visited.has(name)) continue;
    if (!assets.includes(name)) throw new Error(`Missing Runner SEA asset ${name}; update the allowlist in assets.mjs.`);
    visited.add(name);
    const source = readFileSync(new URL(name, runnerSource), 'utf8');
    const module = new vm.SourceTextModule(source, { identifier: name });
    // Older supported Node 22 releases expose dependencySpecifiers instead.
    const imports = module.moduleRequests?.map(({ specifier }) => specifier) ?? module.dependencySpecifiers;
    for (const specifier of imports) {
      if (isBuiltin(specifier)) continue;
      if (!/^(?:\.\/|\.\.\/local-(?:hub|runner)\/)[\w-]+\.mjs$/u.test(specifier)) {
        throw new Error(`Unsupported Runner SEA static import ${specifier} in ${name}.`);
      }
      pending.push(posix.join(posix.dirname(name), specifier));
    }
  }
  const extra = assets.filter(name => !visited.delete(name));
  if (extra.length) throw new Error(`Unused or duplicate Runner SEA assets: ${extra.join(', ')}; update assets.mjs.`);
}
