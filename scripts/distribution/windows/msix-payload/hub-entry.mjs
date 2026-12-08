import { isAbsolute, parse, relative, sep } from 'node:path';
import { realpath, stat } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { createInstalledHubStartup } from './apps/local-hub/registered-review-lifecycle.mjs';
import { parseProviderLaunchRecord } from './apps/local-hub/provider-launch-record.mjs';
import { loadData } from './apps/local-hub/storage/store.mjs';
import { prepareMsixHub, msixHubFailureMessage } from './hub-activation.mjs';

async function prepareFixture(args) {
  const [flag, data, portFlag, port = '4317'] = args;
  const root = parse(data ?? '').root;
  const fullPath = isAbsolute(data ?? '') && (process.platform !== 'win32' || root.length > 1);
  if ((args.length !== 2 && args.length !== 4) || flag !== '--data' || !fullPath ||
      (portFlag !== undefined && portFlag !== '--port') || !/^(?:0|[1-9]\d{3,4})$/u.test(port) ||
      (+port !== 0 && (+port < 1024 || +port > 65535))) {
    throw new Error('Invalid Hub arguments');
  }
  const packageRoot = await realpath(fileURLToPath(new URL('./', import.meta.url)));
  const dataPath = await realpath(data);
  const fromPackage = relative(packageRoot, dataPath);
  if (!isAbsolute(fromPackage) && fromPackage !== '..' && !fromPackage.startsWith('..' + sep)) {
    throw new Error('Hub data belongs outside the package');
  }
  if (!(await stat(dataPath)).isFile()) throw new Error('Expected a Hub data file');
  await loadData(dataPath);
  return { dataPath, port: Number(port), settings: { registration: null, webOptions: { readOnly: true } } };
}

async function main(args) {
  const installed = args.length === 0;
  const shutdown = new AbortController();
  let startup;
  const stop = () => shutdown.abort();
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
  try {
    const { dataPath, port, settings, createListener } = await (installed ? prepareMsixHub() : prepareFixture(args));
    startup = createInstalledHubStartup(shutdown.signal, installed ? { createListener } : undefined);
    const started = await startup.start({ dataPath, port }, settings);
    if (!started) return;
    const { server, lifetime } = started;
    if (!shutdown.signal.aborted) console.log(`Xpotato Hub: http://127.0.0.1:${server.address().port}/project/`);
    await lifetime.catch(error => { if (error.name !== 'AbortError') throw error; });
  } catch (error) {
    console.error(installed ? msixHubFailureMessage(error) : 'Hub startup failed. Use --data <existing absolute JSON outside the package> [--port <0 or 1024-65535>].');
    process.exitCode = 1;
  } finally {
    try {
      await startup?.stop();
    } finally {
      process.off('SIGINT', stop);
      process.off('SIGTERM', stop);
    }
  }
}

// Only CI HubBoot emits this internal invocation. It never enables Hub or Runner operations.
function verifyAuthorityFixture(args) {
  const [, expectedOwnerSid, queuePath, payload] = args;
  if (args.length !== 4 || !/^S-1(?:-[0-9]+)+$/u.test(expectedOwnerSid) ||
      !/^(?:[0-9a-f]{2}){1,4096}$/u.test(payload)) return false;
  const record = parseProviderLaunchRecord(Buffer.from(payload, 'hex'), {
    expectedOwnerSid, queuePath,
    binding: { runnerId: 'runner-fixture', endpointId: 'endpoint:fixture', profileId: 'profile-fixture' },
    fingerprint: Array(32).fill('AB').join(':'),
  });
  return record?.queueId === '12345678-1234-4234-8234-123456789abc' && record.grantOwnerId === 'owner:fixture';
}

const args = process.argv.slice(2);
if (args[0] === '--verify-authority-fixture') {
  if (!verifyAuthorityFixture(args)) process.exitCode = 18;
} else {
  try {
    await main(args);
  } catch (error) {
    console.error(args.length === 0 ? msixHubFailureMessage(error) : 'Hub fixture shutdown failed.');
    process.exitCode = 1;
  }
}
