import { once } from 'node:events';
import { resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { inspect, localPath } from '../local-runner/workspace-paths.mjs';
import { createProviderSetupCoordinator } from './provider-setup-coordinator.mjs';
import { authPreview } from './server.mjs';

export function createProviderSetupPreview({ origin, owner, key, runnerContext }, runtimeOptions) {
  const coordinator = createProviderSetupCoordinator(runnerContext, runtimeOptions);
  const preview = authPreview({
    origin, owner, key, target: coordinator.runnerId, mode: 'keyed', providerSetup: coordinator,
    spawnChild() { throw new Error('Provider setup preview has no device login process'); },
  });
  const lifetime = new AbortController();
  return {
    async listen(port) {
      lifetime.signal.throwIfAborted();
      if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error('Invalid preview port');
      const server = preview.server.listen({ host: '127.0.0.1', port });
      await once(server, 'listening', { signal: lifetime.signal });
      return server.address();
    },
    stop() {
      lifetime.abort();
      coordinator.close();
      return preview.stop();
    },
  };
}

async function main(args) {
  const env = process.env;
  const key = env.HUB_CODEX_AUTH_KEY;
  delete env.HUB_CODEX_AUTH_KEY;
  const port = Number(env.HUB_CODEX_AUTH_PORT ?? '4186');
  const origin = env.HUB_CODEX_AUTH_ORIGIN;
  const owner = env.HUB_CODEX_AUTH_OWNER;
  const [option, source] = args;
  if (process.platform !== 'win32' || process.arch !== 'x64' || args.length !== 2 || option !== '--runner-context' ||
      !source?.endsWith('.mjs') || localPath(source) !== source || !Number.isInteger(port) || port < 1024 || port > 65535 ||
      !/^[A-Za-z0-9_-]{43}$/.test(key ?? '')) throw new Error('Invalid launch configuration');

  // 明示指定した信頼済みローカル起動モジュール。実行ユーザーの登録・承認を
  // 読み取る同期アダプターと、端末内だけで動く probeAccount を公開する。
  inspect(source, 'isFile');
  const { runnerContext } = await import(pathToFileURL(source).href);
  const preview = createProviderSetupPreview({ origin, owner, key, runnerContext });
  try {
    await preview.listen(port);
  } catch (error) {
    await preview.stop();
    throw error;
  }
  console.log('Runner セットアッププレビューのループバック待受を開始しました。');
  process.once('SIGINT', () => { void preview.stop(); });
  process.once('SIGTERM', () => { void preview.stop(); });
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).catch(() => {
    console.error('Runner セットアッププレビューの起動設定とローカル登録・承認を確認してください。');
    process.exitCode = 1;
  });
}
