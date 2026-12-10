import { lstatSync, mkdirSync, statfsSync } from 'node:fs';
import { join } from 'node:path';
import { fail, validId } from './protocol.mjs';
import { inspect, localPath, protectGitGrants, protectWorkspaceFiles, rejectGitAncestors, workspaceDirectories } from './workspace-paths.mjs';

const pathError = () => fail(400, 'Unsafe Runner workspace layout. Check workspace-config on the Runner.');
const capacityError = () => fail(400, 'Runner workspace capacity unavailable. Check workspace-config on the Runner.');

export class InsufficientWorkspaceCapacity extends Error {
  constructor() {
    super('Insufficient Runner workspace capacity. Check workspace-config on the Runner.');
  }
}

function capacity(root, statfs) {
  try {
    const { blocks, bavail, bsize, frsize } = statfs(root, { bigint: true });
    const blockBytes = frsize || bsize;
    const volumeCapacityBytes = Number(blocks * blockBytes);
    const volumeAvailableBytes = Number(bavail * blockBytes);
    if (blockBytes <= 0n || !Number.isSafeInteger(volumeCapacityBytes) || !Number.isSafeInteger(volumeAvailableBytes)
      || volumeAvailableBytes < 0 || volumeAvailableBytes > volumeCapacityBytes) throw new Error('Invalid filesystem capacity');
    return { volumeCapacityBytes, volumeAvailableBytes };
  } catch {
    throw capacityError();
  }
}

export function workspaceAllocation(config, configPath, { statfs = statfsSync } = {}) {
  const configured = Object.hasOwn(config, 'workspaceBudgetBytes');
  const configuredBudgetBytes = configured ? config.workspaceBudgetBytes : null;
  if (configured && (!Number.isSafeInteger(configuredBudgetBytes) || configuredBudgetBytes < 0)) {
    fail(400, 'workspaceBudgetBytes must be a non-negative safe integer in bytes');
  }
  let directories;
  try {
    const path = localPath(configPath);
    directories = workspaceDirectories(config, path);
    protectWorkspaceFiles(config, directories.paths, directories.effectiveCodexHome);
  } catch {
    throw pathError();
  }
  const { workspaceRoot } = directories.paths;

  function checkWorkspace() {
    try {
      const root = directories.verify('workspaceRoot');
      protectWorkspaceFiles(config, directories.paths, directories.effectiveCodexHome);
      protectGitGrants(config, workspaceRoot);
      rejectGitAncestors(workspaceRoot);
      return root;
    } catch {
      throw pathError();
    }
  }

  function budget() {
    const observed = capacity(workspaceRoot, statfs);
    const { volumeAvailableBytes } = observed;
    const effectiveBudgetBytes = Math.min(configuredBudgetBytes ?? volumeAvailableBytes, volumeAvailableBytes);
    return { workspaceRoot, configuredBudgetBytes, ...observed, effectiveBudgetBytes,
      budgetSatisfied: configuredBudgetBytes === null || effectiveBudgetBytes === configuredBudgetBytes };
  }

  function checkAttempt(attemptId) {
    // Hub issues UUIDs. Also reject path aliases and Windows device names.
    if (!validId(attemptId)) fail(400, 'Invalid attempt ID');
    let path;
    const root = checkWorkspace();
    try {
      path = localPath(join(workspaceRoot, attemptId));
      if (Object.hasOwn(directories.paths, 'codexHome')) directories.verify('codexHome');
      if (lstatSync(path, { throwIfNoEntry: false })) throw new Error('Attempt location already exists');
    } catch {
      throw pathError();
    }
    if (configured && !budget().budgetSatisfied) {
      throw new InsufficientWorkspaceCapacity();
    }
    return { path, root };
  }

  return {
    paths: directories.paths,
    defaultHome: directories.defaultHome,
    diagnose() {
      checkWorkspace();
      return budget();
    },
    checkAttempt,
    createAttempt(attemptId) {
      const { path, root } = checkAttempt(attemptId);
      // Exclusive creation: never reuse or clean up an existing directory.
      mkdirSync(path);
      const created = inspect(path, 'isDirectory');
      directories.verify('workspaceRoot');
      if (created.dev !== root.dev) throw pathError();
      return path;
    },
  };
}
