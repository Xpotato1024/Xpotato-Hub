import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { startServer } from './apps/local-hub/server.mjs';

export * from './apps/local-hub/server.mjs';

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  if (args.length && (args.length !== 2 || args[0] !== '--device-profiles' || !args[1])) {
    throw new Error('node server.mjs [--device-profiles <ローカル JSON の絶対パス>]');
  }
  await startServer(args[1]);
}
