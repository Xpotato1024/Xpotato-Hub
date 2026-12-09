import { Buffer } from 'node:buffer';

const TIMEOUT_MS = 3000;
const MAX_OUTPUT_BYTES = 8192;
const STATUS_ARGS = new Map([
  ['codex', Object.freeze(['login', 'status'])],
  ['claude', Object.freeze(['auth', 'status'])],
]);

function codexStatus(exitCode, stdout, stderr) {
  if (stdout !== '') return 'unknown';
  const line = stderr.replace(/\r?\n$/u, '');
  if (exitCode === 0 && line === 'Logged in using ChatGPT') return 'signed-in';
  if (exitCode === 1 && line === 'Not logged in') return 'signed-out';
  return 'unknown';
}

// JSON.parse は重複キーを上書きするため、判定に使うトップレベルのキーも確認する。
function hasUniqueClaudeStatusFields(json) {
  const tokens = /"(?:[^"\\]|\\.)*"([ \t\r\n]*:)?|[[\]{}]/gu;
  const seen = new Set();
  let depth = 0;
  for (const [token, colon] of json.matchAll(tokens)) {
    if (token === '{' || token === '[') depth += 1;
    if (token === '}' || token === ']') depth -= 1;
    if (depth !== 1 || !colon) continue;
    const key = JSON.parse(token.slice(0, -colon.length));
    if (key !== 'loggedIn' && key !== 'authMethod') continue;
    if (seen.has(key)) return false;
    seen.add(key);
  }
  return seen.size === 2;
}

function claudeStatus(exitCode, stdout, stderr) {
  if (stderr !== '') return 'unknown';
  const payload = JSON.parse(stdout);
  if (!payload || typeof payload !== 'object' || Array.isArray(payload) ||
      !hasUniqueClaudeStatusFields(stdout)) return 'unknown';
  const { loggedIn, authMethod } = payload;
  if (exitCode === 0 && loggedIn === true && authMethod === 'claude.ai') return 'signed-in';
  if (exitCode === 1 && loggedIn === false && authMethod === 'none') return 'signed-out';
  return 'unknown';
}

function classify(provider, result) {
  if (!result || typeof result !== 'object' || Array.isArray(result)) return 'unknown';
  const fields = Object.getOwnPropertyDescriptors(result);
  if (Reflect.ownKeys(fields).length !== 3) return 'unknown';
  const exitCode = fields.exitCode?.value;
  const stdout = fields.stdout?.value;
  const stderr = fields.stderr?.value;
  if ((exitCode !== 0 && exitCode !== 1) ||
      typeof stdout !== 'string' || typeof stderr !== 'string' ||
      stdout.length + stderr.length > MAX_OUTPUT_BYTES ||
      Buffer.byteLength(stdout) + Buffer.byteLength(stderr) > MAX_OUTPUT_BYTES) return 'unknown';
  return provider === 'codex' ? codexStatus(exitCode, stdout, stderr) : claudeStatus(exitCode, stdout, stderr);
}

/**
 * ローカルホストが組み立てる注入専用アダプター。enabled が true の場合だけ照会する。
 * launchStatus({ provider, args, signal, timeoutMs, maxOutputBytes }) は、信頼済みのローカル
 * 実行ファイルで固定の args を読み取り専用で実行できる場合に限り使用する。
 * ランチャーは標準出力と標準エラーを合わせた上限を採取中に適用し、期限または中止時に
 * プロセスを終了する。採取が完了した場合だけ { exitCode, stdout, stderr } を返す。
 * 各出力は未加工の UTF-8 文字列とし、異常終了、上限超過、採取失敗などは reject する。
 * 出力とエラーは破棄する。返す値は CLI が報告したアカウント状態で、実行や通信の確認を含まない。
 */
export function createExistingProviderReadiness({ enabled = false, launchStatus } = {}) {
  return async function checkExistingProviderReadiness(provider) {
    const args = STATUS_ARGS.get(provider);
    if (enabled !== true || typeof launchStatus !== 'function' || !args) return 'unknown';

    const controller = new AbortController();
    let timer;
    try {
      const timeout = new Promise((resolve) => {
        timer = setTimeout(() => {
          resolve();
          controller.abort();
        }, TIMEOUT_MS);
      });
      const result = await Promise.race([timeout, launchStatus(Object.freeze({
        provider,
        args,
        signal: controller.signal,
        timeoutMs: TIMEOUT_MS,
        maxOutputBytes: MAX_OUTPUT_BYTES,
      }))]);
      return classify(provider, result);
    } catch {
      return 'unknown';
    } finally {
      clearTimeout(timer);
    }
  };
}
