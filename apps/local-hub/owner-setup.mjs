import { readFile } from 'node:fs/promises';
import {
  isOwnerBootstrapExchangeRequest,
  isOwnerBootstrapExchangeResult,
  isOwnerBootstrapFinishRequest,
  isOwnerBootstrapFinishResult,
} from '../../packages/hub-contracts/owner-bootstrap.mjs';
import { openFirstOwnerRegistration } from './owner-enrollment.mjs';

const entryPath = '/management/owner-setup';
const browserPath = '/management/owner-setup.mjs';
const exchangePath = '/api/local/owner-setup/exchange';
const finishPath = '/api/local/owner-setup/finish';
const modules = new Map([
  [browserPath, new URL('../../project-overview/ui/owner-setup.mjs', import.meta.url)],
  ['/packages/hub-contracts/owner-bootstrap.mjs', new URL('../../packages/hub-contracts/owner-bootstrap.mjs', import.meta.url)],
]);
const maxBody = 64 * 1024;
const loopback = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1']);

export function isOwnerSetupPath(path) {
  return path === entryPath || path === exchangePath || path === finishPath || modules.has(path);
}

async function readJson(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    size += chunk.length;
    if (size > maxBody) return { status: 413 };
    chunks.push(chunk);
  }
  try {
    return { body: JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks))) };
  } catch {
    return { status: 400 };
  }
}

function single(values, expected) {
  return values?.length === 1 && values[0] === expected;
}

function escapeAttribute(value) {
  return value.replaceAll('&', '&amp;').replaceAll('"', '&quot;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
}

// 起動側は検証済み HTTPS ingress 専用の loopback listener にだけこの handler を渡す。
// verifyPrivateIngress は起動側が保持するリクエスト単位の証拠を照合する。
export function createOwnerSetupHandler(browser, { origin, verifyPrivateIngress }) {
  const external = new URL(origin);
  if (external.protocol !== 'https:' || external.origin !== origin ||
      typeof verifyPrivateIngress !== 'function') {
    throw new TypeError('Expected a fixed HTTPS origin and verified private ingress');
  }

  const html = `<!doctype html>
<html lang="ja">
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Hub の初回所有者設定</title>
<main>
  <h1>Hub の初回所有者設定</h1>
  <label for="owner-setup-secret">インストーラーの同意シークレット</label>
  <input id="owner-setup-secret" type="password" autocomplete="off" disabled>
  <button id="owner-setup-submit" type="button" aria-describedby="owner-setup-status" disabled>パスキーを作成</button>
  <p id="owner-setup-status" role="status">この画面では初回設定を開始できません。</p>
</main>
<script id="owner-setup-module" type="module" src="${browserPath}" data-origin="${escapeAttribute(origin)}"
  data-entry-path="${entryPath}" data-exchange-path="${exchangePath}"
  data-finish-path="${finishPath}"></script>
</html>`;
  const headers = {
    'Cache-Control': 'no-store',
    'Content-Security-Policy': "default-src 'none'; script-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
    'Referrer-Policy': 'no-referrer',
    'X-Content-Type-Options': 'nosniff',
  };

  return async function privateOwnerSetup(req, res) {
    const { url, method, headersDistinct: incoming } = req;
    const reply = (status, content, type = 'application/json; charset=utf-8') => {
      res.writeHead(status, { ...headers, 'Content-Type': type });
      res.end(content);
    };
    const reject = status => reply(status, '{"error":"所有者の初期登録を利用できません"}');

    try {
      if (!isOwnerSetupPath(url) || !loopback.has(req.socket.remoteAddress) ||
          !single(incoming.host, external.host) || await verifyPrivateIngress(req) !== true) {
        return reject(404);
      }
      const isLanding = url === entryPath;
      if ((incoming.origin && !single(incoming.origin, origin)) ||
          (!isLanding && incoming['sec-fetch-site'] &&
            !single(incoming['sec-fetch-site'], 'same-origin'))) {
        return reject(403);
      }

      const moduleFile = modules.get(url);
      if (isLanding || moduleFile) {
        if (method !== 'GET' && method !== 'HEAD') return reject(405);
        const type = isLanding ? 'text/html; charset=utf-8' : 'text/javascript; charset=utf-8';
        return reply(200, method === 'HEAD' ? '' : isLanding ? html : await readFile(moduleFile), type);
      }

      if (method !== 'POST') return reject(405);
      if (!single(incoming.origin, origin)) return reject(403);
      if (!single(incoming['content-type'], 'application/json')) return reject(415);
      const { body, status } = await readJson(req);
      if (status) return reject(status);

      if (url === exchangePath) {
        if (!isOwnerBootstrapExchangeRequest(body)) return reject(400);
        const result = await browser.exchange(body.secret);
        if (!result) return reject(403);
        if (!isOwnerBootstrapExchangeResult(result)) return reject(503);
        return reply(200, JSON.stringify(result));
      }

      if (!isOwnerBootstrapFinishRequest(body)) return reject(400);
      const result = await browser.finish(body);
      if (!result) return reject(403);
      if (!isOwnerBootstrapFinishResult(result) || result.credentialId !== body.response.id) {
        return reject(503);
      }
      return reply(200, JSON.stringify(result));
    } catch {
      return reject(503);
    }
  };
}

// authorize を保持するのは信頼済みインストーラーの同意処理だけ。
export function createFirstOwnerSetup(queue, { verifyPrivateIngress, ...registration } = {}) {
  const firstOwner = openFirstOwnerRegistration(queue, registration);
  const privateOwnerSetup = createOwnerSetupHandler(firstOwner.browser, {
    origin: registration.origin, verifyPrivateIngress,
  });
  return Object.freeze({ authorize: () => firstOwner.authorize(), privateOwnerSetup });
}
