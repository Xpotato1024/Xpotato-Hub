import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { startView } from './apps/local-hub/tailnet-view.mjs';

export * from './apps/local-hub/tailnet-view.mjs';

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await startView();
}
