import {
  isOwnerBootstrapExchangeRequest,
  isOwnerBootstrapExchangeResult,
  isOwnerBootstrapFinishRequest,
  isOwnerBootstrapFinishResult,
} from '../../packages/hub-contracts/owner-bootstrap.mjs';

const hubForbidden = Symbol('Hub rejected setup with HTTP 403');

async function post(view, path, payload, signal) {
  const response = await view.fetch(path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    credentials: 'same-origin',
    mode: 'same-origin',
    redirect: 'error',
    cache: 'no-store',
    referrerPolicy: 'no-referrer',
    signal,
    body: JSON.stringify(payload),
  });
  if (response.status === 403) throw hubForbidden;
  if (!response.ok) throw new Error('Request rejected');
  return response.json();
}

export function mountOwnerSetup({ origin, entryPath, exchangePath, finishPath }, view = globalThis) {
  const entryUrl = new URL(entryPath, origin).href;
  if (!view.isSecureContext || view.location?.protocol !== 'https:' || view.location.href !== entryUrl) return;

  const input = view.document.getElementById('owner-setup-secret');
  const button = view.document.getElementById('owner-setup-submit');
  const status = view.document.getElementById('owner-setup-status');
  const PublicKeyCredential = view.PublicKeyCredential;
  if (!input || !button || !status) return;
  if (typeof PublicKeyCredential?.parseCreationOptionsFromJSON !== 'function' ||
      typeof PublicKeyCredential.prototype?.toJSON !== 'function' ||
      typeof view.navigator?.credentials?.create !== 'function') {
    status.textContent = 'このブラウザーではパスキーを作成できません。';
    return;
  }

  const controller = new view.AbortController();
  const { signal } = controller;
  view.addEventListener('pagehide', () => {
    controller.abort();
    input.value = '';
    input.disabled = true;
    button.disabled = true;
  }, { once: true });

  button.addEventListener('click', async () => {
    if (button.disabled || signal.aborted || view.location.href !== entryUrl) return;
    const request = { secret: input.value };
    input.value = '';
    if (!isOwnerBootstrapExchangeRequest(request)) {
      status.textContent = 'インストーラーの同意シークレットを確認してください。';
      return;
    }

    button.disabled = true;
    input.disabled = true;
    status.textContent = 'パスキーの作成を準備しています。';
    let finishing = false;
    try {
      const pending = post(view, exchangePath, request, signal);
      request.secret = '';
      const issued = await pending;
      if (signal.aborted) return;
      if (!isOwnerBootstrapExchangeResult(issued)) throw new Error('Invalid setup challenge');

      const publicKey = PublicKeyCredential.parseCreationOptionsFromJSON(issued.publicKey);
      status.textContent = '初回所有者のパスキーを作成してください。';
      const credential = await view.navigator.credentials.create({ publicKey, signal });
      if (signal.aborted) return;
      if (!(credential instanceof PublicKeyCredential) || credential.type !== 'public-key') {
        throw new Error('Invalid setup credential');
      }

      const submission = { challengeId: issued.challengeId, response: credential.toJSON() };
      if (!isOwnerBootstrapFinishRequest(submission)) throw new Error('Invalid setup response');
      finishing = true;
      status.textContent = 'Hub がパスキーを確認しています。';
      const result = await post(view, finishPath, submission, signal);
      if (signal.aborted) return;
      if (!isOwnerBootstrapFinishResult(result) || result.credentialId !== submission.response.id) {
        throw new Error('Setup was not confirmed');
      }
      status.textContent = 'パスキーを登録しました。';
    } catch (error) {
      if (signal.aborted) return;
      if (finishing && error === hubForbidden) {
        status.textContent = 'インストーラーで新しい初回設定コードを表示して、設定画面を開き直してください。';
        return;
      }
      status.textContent = finishing
        ? '登録結果を確認できませんでした。Hub の管理画面で登録状態を確認してください。'
        : '初回設定を完了できませんでした。設定画面を開き直してください。';
    }
  });

  input.disabled = false;
  button.disabled = false;
  status.textContent = '';
}

const config = globalThis.document?.getElementById('owner-setup-module')?.dataset;
if (config) mountOwnerSetup(config);
