import { writeRunnerProviderReferences } from '../../../apps/local-runner/provider-observe-windows.mjs';

try {
  if (process.argv.length !== 2 || process.stdin.isTTY) throw new Error();
  const chunks = [];
  let size = 0;
  for await (const chunk of process.stdin) {
    size += chunk.length;
    if (size > 4096) throw new Error();
    chunks.push(chunk);
  }
  const bytes = await writeRunnerProviderReferences(Buffer.concat(chunks));
  await new Promise((resolve, reject) => process.stdout.write(bytes, error => error ? reject(error) : resolve()));
} catch {
  console.error('Could not prepare protected Runner provider references.');
  process.exitCode = 1;
}
