import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { startServer } from './apps/local-hub/server.mjs';

export * from './apps/local-hub/server.mjs';

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  if (args[0] === '--start-private-tailnet') {
    const { refuseUnverifiedPrivateTailnetStart } = await import('./apps/local-hub/private-tailnet.mjs');
    refuseUnverifiedPrivateTailnetStart();
  } else if (args[0] === '--check-private-tailnet' && args.length === 3) {
    const { checkPrivateTailnet } = await import('./apps/local-hub/private-tailnet.mjs');
    await checkPrivateTailnet(args[1], args[2]);
    console.log('Tailnet address, CertDomain and WhoIs syntax verified. Windows TCP arrival-interface isolation remains unverified.');
  } else {
    if (args.length && (args.length !== 2 || args[0] !== '--device-profiles' || !args[1])) {
      throw new Error('node server.mjs [--device-profiles <ローカル JSON の絶対パス>] | --check-private-tailnet <IPv4> <FQDN>');
    }
    await startServer(args[1]);
  }
}
