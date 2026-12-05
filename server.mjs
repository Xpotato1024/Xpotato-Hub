import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { startServer } from './apps/local-hub/server.mjs';

export * from './apps/local-hub/server.mjs';

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await startServer();
}
