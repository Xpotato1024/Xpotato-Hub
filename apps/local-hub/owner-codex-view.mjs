import { readFile } from 'node:fs/promises';
import { renderCodexLoginForm } from '../../project-overview/ui/provider-onboarding-status.mjs';
import { validId, validProviderTargetId } from '../local-runner/protocol.mjs';
import { codexLoginPath, handleCodexLogin } from './provider-codex-login.mjs';
import { createReadOnlyViewHandler } from './tailnet-view.mjs';
import { createTailnetPeerLookup, hubHostname, validTailnetLogin, validTailnetUserID } from './private-tailnet.mjs';

const loginModule = '/management/codex-login.mjs';
const securityHeaders = {
  'Cache-Control': 'no-store',
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'Content-Security-Policy': "default-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
};

// Mount only after independently enforcing the ingress interface. The identity
// resolver receives the admitted connection, with no access to HTTP headers.
export async function createPrivateHubIngress({ origin, ownerLogin, ownerUserID, localAddress, backendPort, bridge }) {
  const url = new URL(origin);
  if (origin !== url.origin || url.protocol !== 'https:' || url.hostname.length > 253 || !hubHostname.test(url.hostname) ||
      (url.port && Number(url.port) < 1024) || !validTailnetLogin(ownerLogin) || !validTailnetUserID(ownerUserID) ||
      !Number.isInteger(backendPort) || backendPort < 1024 || backendPort > 65535 ||
      typeof bridge?.startCodexLogin !== 'function') {
    throw new TypeError('Invalid private Hub ingress configuration');
  }
  const identifyPeer = createTailnetPeerLookup(localAddress);
  const script = await readFile(new URL('../../project-overview/ui/codex-login.mjs', import.meta.url));
  const codexLogin = await bridge.startCodexLogin();
  const { runnerId, endpointId, profileId } = codexLogin?.target ?? {};
  if (!validId(runnerId) || !validProviderTargetId(endpointId) || !validProviderTargetId(profileId) ||
      typeof codexLogin.owner !== 'function') throw new Error('Registered Codex login is unavailable');

  const readOnly = createReadOnlyViewHandler(backendPort);
  const page = `<!doctype html>
<html lang="ja">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>Codex ログイン | Xpotato Hub</title>
  <link rel="stylesheet" href="/project/styles.css">
  <script type="module" src="${loginModule}"></script>
</head>
<body>
  <main>
    <a href="/project/">概要に戻る</a>
    <h1>Codex ログイン</h1>
    <p>端末 ${endpointId} / プロファイル ${profileId} / Runner ${runnerId}</p>
    ${renderCodexLoginForm({ runnerId, endpointId, profileId }, { authenticatedIngress: true })}
  </main>
</body>
</html>`;

  return async (req, res) => {
    const reply = (status, payload, type = 'application/json; charset=utf-8') => {
      res.writeHead(status, { ...securityHeaders, 'Content-Type': type });
      res.end(req.method === 'HEAD' ? undefined : payload);
    };
    const deny = () => reply(403, '{"error":"非公開の Hub 経路を確認できません"}');
    const { host, origin: origins, 'sec-fetch-site': fetchSites, 'tailscale-funnel-request': funnel } = req.headersDistinct;
    if (host?.length !== 1 || host[0] !== url.host ||
        (origins && (origins.length !== 1 || origins[0] !== origin)) ||
        (fetchSites && (fetchSites.length !== 1 || !['same-origin', 'none'].includes(fetchSites[0]))) ||
        funnel) return deny();
    let identity;
    try {
      identity = await identifyPeer(req.socket);
    } catch {
      return deny();
    }
    if (req.socket.destroyed || !identity) return deny();

    const pageRequest = req.url === '/management';
    const moduleRequest = req.url === loginModule;
    const action = req.url === codexLoginPath + 'start' ? 'start'
      : req.url === codexLoginPath + 'status' ? 'status' : undefined;
    if (!pageRequest && !moduleRequest && !action) return readOnly(req, res);
    if (identity.login !== ownerLogin || identity.userID !== ownerUserID) return deny();
    if (action) {
      if (req.method !== 'POST') res.setHeader('Allow', 'POST');
      try {
        const result = await handleCodexLogin(req, action, codexLogin, origin, () => true);
        return reply(200, JSON.stringify(result));
      } catch (error) {
        return reply(error.status || 503, '{"error":"Codex ログインを利用できません"}');
      }
    }
    if (!['GET', 'HEAD'].includes(req.method)) {
      res.setHeader('Allow', 'GET, HEAD');
      return reply(405, '{"error":"不正なmethod"}');
    }
    if (req.headers['transfer-encoding'] || ![undefined, '0'].includes(req.headers['content-length'])) {
      return reply(400, '{"error":"読取requestにbodyは不要です"}');
    }
    if (moduleRequest) return reply(200, script, 'text/javascript; charset=utf-8');
    res.setHeader('X-Hub-Local-Management', 'available');
    return reply(200, page, 'text/html; charset=utf-8');
  };
}
