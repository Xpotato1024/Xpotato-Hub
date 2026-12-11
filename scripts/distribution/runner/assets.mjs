import { readFileSync } from 'node:fs';
import { isBuiltin } from 'node:module';
import vm from 'node:vm';

// Keep this allowlist explicit. The launcher extracts each asset by its flat filename.
export const runnerAssets = [
  'cli.mjs', 'runner.mjs', 'transport.mjs', 'observation-transport.mjs', 'sqlite.mjs', 'protocol.mjs',
  'host-memory-task.mjs', 'fixed-git-observer.mjs', 'observation-client.mjs',
  'registered-correction.mjs', 'registered-correction-mxc.mjs', 'source-correction.mjs', 'correction-binding.mjs',
  'watch.mjs', 'document-review.mjs', 'git-preflight.mjs', 'git-contract.mjs',
  'workspace-inventory.mjs', 'workspace-paths.mjs', 'workspace-allocation.mjs',
];

export const runnerSource = new URL('../../../apps/local-runner/', import.meta.url);

export function verifyRunnerAssets(assets = runnerAssets) {
  const pending = ['cli.mjs'];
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
      if (!/^\.\/[\w-]+\.mjs$/u.test(specifier)) {
        throw new Error(`Unsupported Runner SEA static import ${specifier} in ${name}; expected a flat .mjs asset.`);
      }
      pending.push(specifier.slice(2));
    }
  }
  const extra = assets.filter(name => !visited.delete(name));
  if (extra.length) throw new Error(`Unused or duplicate Runner SEA assets: ${extra.join(', ')}; update assets.mjs.`);
}
