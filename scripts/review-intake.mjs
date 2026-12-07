import { initReviewIntake } from '../apps/local-hub/review-intake.mjs';

async function main([action, argument, ...extra]) {
  if (extra.length) return 2;
  if (action === 'init' && argument) {
    initReviewIntake(argument);
    return 0;
  }
  const key = process.env.HUB_REVIEW_INTAKE_OPERATOR_KEY;
  const port = Number(argument);
  if (action !== 'operator' || !/^\d{4,5}$/.test(argument ?? '') || port < 1024 || port > 65535 ||
      !/^[a-f0-9]{64}$/.test(key ?? '')) return 2;
  const chunks = [];
  let bytes = 0;
  for await (const chunk of process.stdin) {
    bytes += chunk.length;
    if (bytes > 65536) return 2;
    chunks.push(chunk);
  }
  const response = await fetch(`http://127.0.0.1:${port}/local-review/api/intake-operator`, {
    method: 'POST', redirect: 'error', signal: AbortSignal.timeout(35_000),
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${key}` },
    body: Buffer.concat(chunks),
  });
  process.stdout.write(await response.text() + '\n');
  return response.ok ? 0 : 1;
}

try {
  process.exitCode = await main(process.argv.slice(2));
  if (process.exitCode === 2) {
    process.stderr.write('使い方: review-intake.mjs init ABSOLUTE_DB | review-intake.mjs operator PORT < REQUEST.json\n');
  }
} catch {
  process.stderr.write('ローカルレビュー受付に接続できないか、台帳を初期化できませんでした。\n');
  process.exitCode = 1;
}
