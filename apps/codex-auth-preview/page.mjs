import { createHash } from 'node:crypto';
import { deviceUrl } from './login.mjs';

function screen(window, document) {
  const element = id => document.getElementById(id);
  const form = element('unlock');
  const key = element('key');
  const panel = element('panel');
  const target = element('target');
  const returnAddress = element('return-address');
  returnAddress.textContent = window.location.origin + '/';
  const code = element('code');
  const expiry = element('expiry');
  const copy = element('copy');
  const copyResult = element('copy-result');
  const challenge = element('challenge');
  const status = element('status');
  const check = element('check');
  const start = element('start');
  const reauth = element('reauth');
  const cancel = element('cancel');
  const messages = {
    unchecked: '認証状態を確認してください。',
    checking: '認証状態を確認中…',
    'auth-required': 'ChatGPT へのログインが必要です。',
    'auth-recognized': 'Codex が ChatGPT の認証を確認しました。',
    starting: 'デバイスコードを発行中…',
    waiting: '公式ページを開き、表示されたコードを入力してください。',
    confirming: 'ログイン結果を確認中…',
    cancelled: '認証を取り消しました。再開するには状態を確認してください。',
    expired: 'コードの表示期限が切れました。再開するには状態を確認してください。',
    failed: 'ログインに失敗しました。再開するには状態を確認してください。',
    unavailable: '認証状態を確認できません。もう一度確認してください。',
  };
  let inFlight = false;
  let hidden = false;
  let expiresAt = 0;
  let pendingCopy;
  let accessRevision = 0;

  function clearCode() {
    if (challenge.hidden) return;
    code.textContent = '';
    expiry.textContent = '';
    expiry.removeAttribute('datetime');
    copyResult.textContent = '';
    challenge.hidden = true;
    expiresAt = 0;
    pendingCopy = undefined;
  }

  function denyAccess(response) {
    accessRevision++;
    clearCode();
    panel.hidden = true;
    if (form) form.hidden = response !== 401;
    status.textContent = response === 410 ? '試用の受付時間が終了しました。'
      : response === 401 && form ? '接続キーを入力してください。' : 'この画面にアクセスできません。';
  }

  function render(data) {
    if (target.textContent !== data.target) target.textContent = data.target;
    const message = messages[data.state] ?? messages.unavailable;
    if (status.textContent !== message) status.textContent = message;
    if (form && !form.hidden) form.hidden = true;
    if (panel.hidden) panel.hidden = false;
    check.disabled = Boolean(data.busy) || data.state === 'waiting';
    start.hidden = data.state !== 'auth-required';
    reauth.hidden = data.state !== 'auth-recognized';
    cancel.hidden = !['waiting', 'starting', 'confirming'].includes(data.state);
    if (data.state === 'waiting' && typeof data.code === 'string' && /^[A-Z0-9-]{4,32}$/i.test(data.code) &&
        Number.isFinite(data.expiresAt) && data.expiresAt > Date.now()) {
      if (code.textContent !== data.code) {
        clearCode();
        code.textContent = data.code;
        challenge.hidden = false;
      }
      if (expiresAt !== data.expiresAt) {
        expiresAt = data.expiresAt;
        const time = new Date(expiresAt);
        expiry.dateTime = time.toISOString();
        expiry.textContent = time.toLocaleTimeString('ja-JP', { hour: '2-digit', minute: '2-digit', second: '2-digit' });
      }
    } else {
      clearCode();
    }
  }

  async function request(path, body) {
    const result = await window.fetch('/api/' + path, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      credentials: 'same-origin',
      cache: 'no-store',
      redirect: 'error',
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    return { status: result.status, data: await result.json() };
  }

  async function act(action) {
    if (inFlight || hidden) return;
    inFlight = true;
    const revision = accessRevision;
    if (action !== 'status') {
      clearCode();
      status.textContent = '処理中…';
    }
    try {
      const { status: response, data } = await request(action);
      if (hidden || revision !== accessRevision) return;
      if (response === 200) render(data);
      else denyAccess(response);
    } catch {
      if (hidden || revision !== accessRevision) return;
      clearCode();
      status.textContent = '接続できません。通信を確認してください。';
    } finally {
      inFlight = false;
    }
  }

  form?.addEventListener('submit', async event => {
    event.preventDefault();
    if (inFlight) return;
    inFlight = true;
    const entered = key.value;
    key.value = '';
    let unlocked = false;
    try {
      const { status: response } = await request('session', { key: entered.trim() });
      if (response === 429) {
        form.hidden = true;
        status.textContent = '接続キーの受付は終了しました。ホスト側で試用サービスを再起動してください。';
      } else if (response === 200) {
        unlocked = true;
        form.hidden = true;
      } else {
        status.textContent = '接続キーを確認してください。';
      }
    } catch {
      status.textContent = '接続できません。通信を確認してください。';
    } finally {
      inFlight = false;
    }
    if (unlocked) void act('status');
  });
  const providerMessages = {
    connected: '公式 API がキーを受け付けました。',
    'setup-required': '設定が必要です。承認済みの API キーをホストで設定してください。',
    'auth-rejected': '公式 API がキーを拒否しました。ホストでキーと権限を確認してください。',
    unavailable: 'API キーを確認できません。もう一度お試しください。',
  };

  for (const name of ['claude', 'gemini']) {
    const button = element(name + '-check');
    const result = element(name + '-result');
    button.addEventListener('click', async () => {
      if (hidden || panel.hidden || button.disabled) return;
      button.disabled = true;
      result.textContent = '確認中…';
      try {
        const { status: response, data } = await request('providers/' + name);
        if (hidden || panel.hidden) return;
        if (response === 401 || response === 403) denyAccess(response);
        else {
          result.textContent = response === 200 && Object.hasOwn(providerMessages, data.state)
            ? providerMessages[data.state]
            : providerMessages.unavailable;
        }
      } catch {
        if (!hidden && !panel.hidden) result.textContent = providerMessages.unavailable;
      } finally {
        button.disabled = false;
      }
    });
  }

  copy.addEventListener('click', async () => {
    if (hidden || panel.hidden || challenge.hidden || pendingCopy) return;
    if (Date.now() >= expiresAt) {
      clearCode();
      return;
    }
    const attempt = Symbol();
    pendingCopy = attempt;
    const focused = document.activeElement;
    let copied = false;
    try {
      await window.navigator.clipboard.writeText(code.textContent);
      copied = true;
    } catch {
      // Manual copying is available when the browser denies clipboard access.
    }
    if (pendingCopy !== attempt) return;
    pendingCopy = undefined;
    if (Date.now() >= expiresAt) {
      clearCode();
      return;
    }
    if (copied) {
      copyResult.textContent = 'コードをコピーしました。';
    } else {
      copyResult.textContent = '自動でコピーできませんでした。コードを選択してコピーしてください。';
      const selection = window.getSelection();
      if (selection && document.activeElement === focused) {
        const range = document.createRange();
        range.selectNodeContents(code);
        selection.removeAllRanges();
        selection.addRange(range);
      }
    }
  });

  check.addEventListener('click', () => { void act('check'); });
  start.addEventListener('click', () => { void act('start'); });
  reauth.addEventListener('click', () => { void act('reauth'); });
  cancel.addEventListener('click', () => { void act('cancel'); });
  window.addEventListener('pagehide', () => {
    hidden = true;
    if (key) key.value = '';
    clearCode();
  });
  window.addEventListener('pageshow', () => {
    hidden = false;
    void act('status');
  });
  window.setInterval(() => {
    if (expiresAt && Date.now() >= expiresAt) clearCode();
    if (!panel.hidden) return act('status');
  }, 1500);
}

const script = `(${screen.toString()})(window, document);`;
const style = `
  :root { color-scheme: light dark; font: 100% system-ui, sans-serif; }
  body { margin: 0; }
  main { max-width: 29rem; margin: 6vh auto; padding: 1rem 1.25rem; }
  h1 { font-size: 1.55rem; }
  p { line-height: 1.6; }
  input, button, .official { box-sizing: border-box; font: inherit; min-height: 2.75rem; padding: .55rem .75rem; }
  input, button { width: 100%; margin: .35rem 0; }
  .official { display: block; text-align: center; border: 1px solid currentColor; border-radius: .25rem; }
  #code { display: block; text-align: center; font: bold 1.6rem ui-monospace, monospace; overflow-wrap: anywhere; -webkit-user-select: text; user-select: text; }
  #target, #return-address { overflow-wrap: anywhere; }
`;
const hash = source => `'sha256-${createHash('sha256').update(source).digest('base64')}'`;
export const pagePolicy = [
  "default-src 'none'", "base-uri 'none'", "frame-ancestors 'none'", "form-action 'none'",
  "connect-src 'self'", `script-src ${hash(script)}`, `style-src ${hash(style)}`,
].join('; ');

const unlockForm = `<form id="unlock" method="post" autocomplete="off" hidden>
  <label for="key">所有者の接続キー</label>
  <input id="key" type="password" required maxlength="60" autocomplete="off" autocapitalize="none" spellcheck="false">
  <button type="submit">接続する</button>
</form>`;

export const page = ({ serveOnly }) => `<!doctype html>
<html lang="ja"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Codex 認証</title><style>${style}</style></head>
<body><main>
<h1>Codex 認証</h1>
<p id="status" role="status">接続を確認中…</p>
${serveOnly ? '' : unlockForm}
<section id="panel" hidden>
  <p id="target"></p>
  <p>コードを発行する前に、Safari アプリで <strong id="return-address"></strong> を開いてください。</p>
  <button id="check" type="button">認証状態を確認</button>
  <button id="start" type="button" hidden>デバイスコードを発行</button>
  <button id="reauth" type="button" hidden>再認証のコードを発行</button>
  <div id="challenge" hidden>
    <p><code id="code" tabindex="0"></code></p>
    <p>コードの有効期限 <time id="expiry"></time></p>
    <button id="copy" type="button">コピー</button>
    <p id="copy-result" role="status"></p>
    <a class="official" href="${deviceUrl}" target="_blank" rel="noopener noreferrer">OpenAI 公式ページを開く（別タブ）</a>
    <p>${serveOnly
      ? '入力後は Safari で元の試用タブに戻ってください。タブが見つからない場合は、上の試用 URL を Safari で開き直してください。'
      : '入力後は Safari で接続キーを入力した試用タブに戻ってください。'}</p>
  </div>
  <button id="cancel" type="button" hidden>取り消す</button>
  <section aria-labelledby="claude-heading">
    <h2 id="claude-heading">Claude</h2>
    <p>ホストに設定した Claude API キーを確認できます。購読アカウントでのログインはこの試用画面では未対応です。</p>
    <a class="official" href="https://platform.claude.com/keys/api-keys" target="_blank" rel="noopener noreferrer">Claude Console の API キーを開く</a>
    <button id="claude-check" type="button">Claude API キーを確認</button>
    <p id="claude-result" role="status"></p>
  </section>
  <section aria-labelledby="gemini-heading">
    <h2 id="gemini-heading">Gemini</h2>
    <p>ホストに設定した Gemini API キーを確認できます。購読アカウントでのログインはこの試用画面では未対応です。</p>
    <a class="official" href="https://aistudio.google.com/apikey" target="_blank" rel="noopener noreferrer">Google AI Studio の API キーを開く</a>
    <button id="gemini-check" type="button">Gemini API キーを確認</button>
    <p id="gemini-result" role="status"></p>
  </section>
</section>
<noscript>この画面には JavaScript が必要です。</noscript>
</main><script>${script}</script></body></html>
`;
