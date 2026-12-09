import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import test from 'node:test';
import { mountOwnerSetup } from '../../project-overview/ui/owner-setup.mjs';
import { createOwnerSetupHandler, isOwnerSetupPath } from './owner-setup.mjs';

const origin = 'https://hub.example.test';
const entry = '/management/owner-setup';
const exchange = '/api/local/owner-setup/exchange';
const finish = '/api/local/owner-setup/finish';
const script = '/management/owner-setup.mjs';
const contract = '/packages/hub-contracts/owner-bootstrap.mjs';

async function dispatch(handler, url, {
  method = 'GET', chunks = [], contentType,
} = {}) {
  const req = Readable.from(chunks);
  req.url = url;
  req.method = method;
  req.headersDistinct = { host: [new URL(origin).host], origin: [origin] };
  req.socket = { remoteAddress: '127.0.0.1' };
  if (contentType) req.headersDistinct['content-type'] = contentType;
  const response = {
    writeHead(status, headers) { Object.assign(this, { status, headers }); },
    end(body) { this.body = String(body); },
  };
  await handler(req, response);
  return response;
}

test('初回設定の全ルートは通常リスナーの拒否対象であり、専用リスナーでも ingress 検証を要する', async () => {
  const denied = createOwnerSetupHandler(undefined, { origin, verifyPrivateIngress: () => false });
  const allowed = createOwnerSetupHandler(undefined, { origin, verifyPrivateIngress: () => true });
  for (const path of [entry, script, contract, exchange, finish]) {
    assert.equal(isOwnerSetupPath(path), true, path);
    assert.equal((await dispatch(denied, path)).status, 404, path);
  }
  const page = await dispatch(allowed, entry);
  assert.equal(page.status, 200);
  assert.match(page.headers['Content-Security-Policy'], /(?:^|; )script-src 'self';/);
  assert.match(page.body, /<script id="owner-setup-module" type="module" src="\/management\/owner-setup\.mjs"[^>]*><\/script>/);
  assert.doesNotMatch(page.body, /maxlength=|<script[^>]*>\s*[^<\s]/);
  for (const path of [script, contract]) {
    const module = await dispatch(allowed, path);
    assert.equal(module.status, 200);
    assert.match(module.headers['Content-Type'], /^text\/javascript;/);
  }
  for (const path of [`${entry}?`, `${entry}?secret=ignored`, `${contract}?`, '/packages/hub-contracts/other.mjs']) {
    assert.equal((await dispatch(allowed, path)).status, 404, path);
  }
});

test('両方の POST で Content-Type と本文のバイト上限を検証する', async () => {
  const handler = createOwnerSetupHandler(undefined, { origin, verifyPrivateIngress: () => true });
  for (const url of [exchange, finish]) {
    const send = (chunks, contentType) => dispatch(handler, url, {
      method: 'POST', chunks, contentType,
    });
    for (const type of [undefined, ['text/plain'], ['application/json; charset=utf-8'],
      ['application/json', 'application/json']]) {
      assert.equal((await send([Buffer.from('null')], type)).status, 415);
    }
    const cap = 65_536;
    const padding = Buffer.alloc(cap - Buffer.byteLength('{}'), 0x20);
    assert.equal((await send([Buffer.from('{}'), padding], ['application/json'])).status, 400);
    assert.equal((await send([Buffer.from('{}'), padding, Buffer.from(' ')], ['application/json'])).status, 413);
    assert.equal((await send([Buffer.from('{')], ['application/json'])).status, 400);
  }
});

test('仮想ブラウザーは正規の設定 URL で手入力を受け付け、送信前に入力欄を消去する', async () => {
  let verified = true;
  const handler = createOwnerSetupHandler(undefined, { origin, verifyPrivateIngress: () => verified });
  const page = await dispatch(handler, entry);
  assert.equal(page.status, 200);
  const input = { value: '', disabled: true };
  const status = { textContent: '' };
  let click;
  let sent;
  const button = {
    disabled: true,
    addEventListener(type, listener) {
      assert.equal(type, 'click');
      click = listener;
    },
  };
  const elements = new Map([
    ['owner-setup-secret', input],
    ['owner-setup-submit', button],
    ['owner-setup-status', status],
  ]);
  class VirtualCredential {
    static parseCreationOptionsFromJSON() { assert.fail('Unexpected WebAuthn options'); }
    toJSON() { assert.fail('Unexpected WebAuthn credential'); }
  }
  const grant = Buffer.alloc(32, 17).toString('base64url');
  const view = Object.assign(new EventTarget(), {
    AbortController,
    isSecureContext: true,
    document: { getElementById: id => elements.get(id) },
    PublicKeyCredential: VirtualCredential,
    navigator: { credentials: { create() { assert.fail('Unexpected credential creation'); } } },
    async fetch(path, options) {
      const body = JSON.parse(options.body);
      sent = { path, body, inputValue: input.value };
      const response = await dispatch(handler, path, {
        method: options.method,
        contentType: [options.headers['Content-Type']],
        chunks: [Buffer.from(options.body)],
      });
      sent.status = response.status;
      return { ok: response.status === 200 };
    },
  });
  const config = Object.fromEntries(
    Array.from(page.body.matchAll(/data-(origin|entry-path|exchange-path|finish-path)="([^"]+)"/g),
      ([, name, value]) => [name.replace(/-([a-z])/g, (_, letter) => letter.toUpperCase()), value]),
  );
  for (const suffix of ['?', '#', '?secret=ignored', '#secret=ignored']) {
    view.location = new URL(`${entry}${suffix}`, origin);
    mountOwnerSetup(config, view);
    assert.equal(click, undefined);
  }
  view.location = new URL(entry, origin);
  mountOwnerSetup(config, view);
  assert.equal(input.disabled, false);
  input.value = grant;
  verified = false;
  await click();
  assert.deepEqual(sent, { path: exchange, body: { secret: grant }, inputValue: '', status: 404 });
  assert.match(status.textContent, /初回設定を完了できませんでした/);
});
