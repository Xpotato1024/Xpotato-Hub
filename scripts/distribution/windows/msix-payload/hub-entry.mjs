import { once } from 'node:events';
import { isAbsolute, parse, relative, sep } from 'node:path';
import { realpath, stat } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { createServer } from './apps/local-hub/server.mjs';
import { loadData } from './apps/local-hub/storage/store.mjs';

async function main(args) {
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

  const server = createServer(dataPath);
  const stop = () => server.close();
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
  try {
    await once(server.listen({ host: '127.0.0.1', port: Number(port) }), 'listening');
    console.log(`Xpotato Hub: http://127.0.0.1:${server.address().port}/project/`);
    await once(server, 'close');
  } finally {
    process.off('SIGINT', stop);
    process.off('SIGTERM', stop);
  }
}

try {
  await main(process.argv.slice(2));
} catch {
  console.error('Hub startup failed. Use --data <existing absolute JSON outside the package> [--port <0 or 1024-65535>].');
  process.exitCode = 1;
}
