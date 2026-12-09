import { availableParallelism, cpus, hostname, release, totalmem, type } from 'node:os';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isDeviceCoreCount, isDeviceLabel, parseDeviceProfiles } from '../apps/local-hub/device-profiles.mjs';

export function inventoryProfile(id, kind, { host, os, models, logicalCores, memoryCapacityBytes }) {
  const cpuModel = models[0]?.trim();
  const device = { id, kind };
  if (isDeviceLabel(host) && !/^unknown$/i.test(host) &&
      host.split('.').every(part => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i.test(part))) {
    device.label = host;
  }
  if (isDeviceLabel(os)) device.os = os;
  if (isDeviceLabel(cpuModel) && !/^unknown$/i.test(cpuModel) && models.every(model => model.trim() === cpuModel)) {
    device.cpuModel = cpuModel;
  }
  if (isDeviceCoreCount(logicalCores)) device.logicalCores = logicalCores;
  if (Number.isSafeInteger(memoryCapacityBytes) && memoryCapacityBytes > 0) device.memoryCapacityBytes = memoryCapacityBytes;
  const document = { version: 1, devices: [device] };
  parseDeviceProfiles(JSON.stringify(document));
  return document;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const [id, kind, ...extra] = process.argv.slice(2);
    if (extra.length) throw new Error();
    const document = inventoryProfile(id, kind, {
      host: hostname(),
      logicalCores: availableParallelism(),
      os: `${type()} ${release()}`, models: cpus().map(cpu => cpu.model), memoryCapacityBytes: totalmem(),
    });
    console.log(JSON.stringify(document, null, 2));
  } catch {
    console.error('node scripts/export-device-profile.mjs <端末 ID> <cloud|desktop|laptop|server>');
    process.exitCode = 1;
  }
}
