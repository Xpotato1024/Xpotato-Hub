import { writeProviderLaunchRecord } from '../../../apps/local-hub/provider-launch-record.mjs';

const [flag, grantOwnerId, ...extra] = process.argv.slice(2);
if (flag !== '--grant-owner' || !grantOwnerId || extra.length) {
  console.error('Usage: node write-provider-launch-record.mjs --grant-owner <existing grant owner ID>');
  process.exitCode = 2;
} else {
  try {
    const bytes = await writeProviderLaunchRecord(grantOwnerId, process.env);
    await new Promise((resolve, reject) => process.stdout.write(bytes, error => error ? reject(error) : resolve()));
  } catch {
    console.error('Could not prepare the provider launch record. Check the protected selector and active enrolled queue.');
    process.exitCode = 1;
  }
}
