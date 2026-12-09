import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, realpathSync } from 'node:fs';
import { isAbsolute } from 'node:path';
import { validId } from '../local-runner/protocol.mjs';

export const deviceLimit = 30;
const gpuLimit = 8;
const maxBytes = 128 * 1024;
export const localPath = path => typeof path === 'string' && isAbsolute(path)
  && (process.platform !== 'win32' || /^[a-z]:[\\/]/i.test(path) && !path.slice(2).includes(':'))
  && !path.startsWith('//');

function requireValid(condition) {
  if (!condition) throw new Error('Invalid device profiles');
}

function keys(value, allowed) {
  requireValid(value && typeof value === 'object' && !Array.isArray(value) &&
    Object.keys(value).every(key => allowed.includes(key)));
}

// Display labels only. Exclude path and URL separators, markup, and control characters.
export const isDeviceLabel = value => typeof value === 'string' && value.length <= 96 && value === value.trim()
  && /^[\p{L}\p{N}][\p{L}\p{M}\p{N} .,+@()_–-]*$/u.test(value);
const integer = (max, min = 0) => value => Number.isSafeInteger(value) && value >= min && value <= max;
const bytes = integer(Number.MAX_SAFE_INTEGER);
export const isDeviceCoreCount = integer(65536, 1);
const percentage = value => Number.isFinite(value) && value >= 0 && value <= 100;
const optional = (value, validator) => requireValid(value === undefined || validator(value));

function hardware(profile) {
  optional(profile.label, isDeviceLabel);
  optional(profile.os, isDeviceLabel);
  optional(profile.cpuModel, isDeviceLabel);
  optional(profile.logicalCores, isDeviceCoreCount);
  optional(profile.allocatedLogicalCores, isDeviceCoreCount);
  optional(profile.memoryCapacityBytes, bytes);
  optional(profile.memoryQuotaBytes, bytes);
  optional(profile.workspaceStorageLimitBytes, bytes);
  requireValid((profile.allocatedLogicalCores ?? 0) <= (profile.logicalCores ?? Infinity));
  requireValid((profile.memoryQuotaBytes ?? 0) <= (profile.memoryCapacityBytes ?? Infinity));
  if (profile.gpus !== undefined) {
    requireValid(Array.isArray(profile.gpus) && profile.gpus.length <= gpuLimit);
    for (const gpu of profile.gpus) {
      keys(gpu, ['name', 'capacityBytes']);
      requireValid(isDeviceLabel(gpu.name));
      optional(gpu.capacityBytes, bytes);
    }
  }
}

function measurement(value, gpus, now) {
  keys(value, ['measuredAt', 'cpuPercent', 'memoryPercent', 'workspaceUsedBytes', 'gpuPercents']);
  requireValid(integer(now, 1)(value.measuredAt) && Object.keys(value).length > 1);
  optional(value.cpuPercent, percentage);
  optional(value.memoryPercent, percentage);
  optional(value.workspaceUsedBytes, bytes);
  if (value.gpuPercents !== undefined) {
    requireValid(Array.isArray(value.gpuPercents) && gpus?.length > 0 &&
      value.gpuPercents.length === gpus.length && value.gpuPercents.some(percentage) &&
      value.gpuPercents.every(percent => percent === null || percentage(percent)));
  }
}

export function parseDeviceProfiles(json, now = Date.now()) {
  const value = JSON.parse(json);
  keys(value, ['version', 'devices']);
  requireValid(value.version === 1 && Array.isArray(value.devices) && value.devices.length <= deviceLimit);
  const profiles = new Map();
  for (const device of value.devices) {
    keys(device, ['id', 'kind', 'label', 'os', 'cpuModel', 'logicalCores', 'allocatedLogicalCores',
      'memoryCapacityBytes', 'memoryQuotaBytes', 'workspaceStorageLimitBytes', 'gpus', 'measurement']);
    const { id, ...profile } = device;
    requireValid(validId(id) && !profiles.has(id) && ['cloud', 'desktop', 'laptop', 'server'].includes(profile.kind));
    hardware(profile);
    if (profile.measurement !== undefined) measurement(profile.measurement, profile.gpus, now);
    profiles.set(id, profile);
  }
  return profiles;
}

export function readDeviceProfiles(path) {
  const profiles = new Map();
  if (path === undefined) return { profiles };
  try {
    requireValid(localPath(path));
    const resolved = realpathSync(path);
    requireValid(localPath(resolved) && lstatSync(resolved).isFile());
    const fd = openSync(resolved, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0));
    try {
      const info = fstatSync(fd);
      requireValid(info.isFile() && info.size <= maxBytes);
      const buffer = Buffer.alloc(maxBytes + 1);
      let size = 0;
      while (size < buffer.length) {
        const count = readSync(fd, buffer, size, buffer.length - size, null);
        if (!count) break;
        size += count;
      }
      requireValid(size <= maxBytes);
      return { profiles: parseDeviceProfiles(new TextDecoder('utf-8', { fatal: true }).decode(buffer.subarray(0, size))) };
    } finally {
      closeSync(fd);
    }
  } catch {
    return { profiles, profileStatus: 'unavailable' };
  }
}
