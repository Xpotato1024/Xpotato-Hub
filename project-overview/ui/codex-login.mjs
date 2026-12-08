const codexLoginForm = document.getElementById('management-codex-login');
if (codexLoginForm) {
  const ownerForm = document.getElementById('management-codex-owner');
  const startForm = document.getElementById('management-codex-start');
  const keyInput = ownerForm?.querySelector('input');
  const verifyButton = ownerForm?.querySelector('button');
  const button = startForm.querySelector('button');
  const message = codexLoginForm.querySelector('[role="status"]');
  const code = codexLoginForm.querySelector('code');
  const challenge = code.parentElement;
  const { runnerId, endpointId, profileId } = codexLoginForm.dataset;
  const target = JSON.stringify({ runnerId, endpointId, profileId });
  const labels = {
    idle: '', queued: '登録済み Runner の応答を待っています。',
    starting: 'Codex のログインを開始しています。',
    waiting: '公式ページでコードを入力してください。',
    confirming: 'Runner で Codex のログイン状態を確認しています。',
    completed: 'Codex のログインが完了しました。',
    'already-signed-in': 'この Runner はすでに Codex にログインしています。',
    'auth-required': 'Runner で Codex のログインを確認できませんでした。',
    expired: 'コードの有効期限が切れました。',
    failed: 'Codex のログインに失敗しました。',
    unavailable: 'この Runner で Codex ログインを利用できません。',
  };
  let poll;
  let expiry;
  let request;
  let ownerKey;

  function hideCode() {
    clearTimeout(expiry);
    code.textContent = '';
    challenge.hidden = true;
  }

  async function login(action) {
    clearTimeout(poll);
    const controller = new AbortController();
    request = controller;
    button.disabled = true;
    if (verifyButton) verifyButton.disabled = true;
    try {
      const headers = { 'Content-Type': 'application/json' };
      if (ownerForm) headers.Authorization = 'Bearer ' + ownerKey;
      const response = await fetch('/api/local/provider-login/codex/' + action, {
        method: 'POST', headers,
        body: target, cache: 'no-store', signal: controller.signal,
      });
      if (response.status === 401 && ownerForm) {
        hideCode();
        ownerKey = undefined;
        ownerForm.hidden = false;
        startForm.hidden = true;
        message.textContent = '所有者キーを確認できませんでした。';
        return;
      }
      if (!response.ok) throw new Error('Codex login unavailable');
      const result = await response.json();
      if (controller.signal.aborted) return;
      if (ownerForm) ownerForm.hidden = true;
      startForm.hidden = false;
      const active = ['queued', 'starting', 'waiting', 'confirming'].includes(result.state);
      const label = Object.hasOwn(labels, result.state) ? labels[result.state] : labels.unavailable;
      if (message.textContent !== label) message.textContent = label;
      if (result.state === 'waiting' && result.expiresAt > Date.now()) {
        if (code.textContent !== result.code) code.textContent = result.code;
        challenge.hidden = false;
        clearTimeout(expiry);
        expiry = setTimeout(hideCode, result.expiresAt - Date.now());
      } else hideCode();
      if (active) poll = setTimeout(() => void login('status'), 1500);
      else if (result.state === 'unavailable') {
        ownerKey = undefined;
        startForm.hidden = true;
      } else button.disabled = false;
    } catch {
      if (controller.signal.aborted) return;
      hideCode();
      message.textContent = labels.unavailable;
      ownerKey = undefined;
      if (ownerForm) ownerForm.hidden = true;
      startForm.hidden = true;
    } finally {
      if (verifyButton) verifyButton.disabled = false;
    }
  }

  ownerForm?.addEventListener('submit', event => {
    event.preventDefault();
    if (verifyButton.disabled) return;
    ownerKey = keyInput.value;
    keyInput.value = '';
    void login('status');
  });
  startForm.addEventListener('submit', event => {
    event.preventDefault();
    if (!button.disabled) void login('start');
  });
  window.addEventListener('pagehide', () => {
    request?.abort();
    clearTimeout(poll);
    hideCode();
    ownerKey = undefined;
    if (ownerForm) ownerForm.hidden = false;
    startForm.hidden = true;
    message.textContent = '';
  });
  if (!ownerForm) void login('status');
}
