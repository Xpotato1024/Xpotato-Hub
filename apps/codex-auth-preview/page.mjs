import { createHash } from 'node:crypto';
import { deviceUrl } from './login.mjs';

function screen(window, document) {
  const element = id => document.getElementById(id);
  const form = element('unlock');
  const key = element('key');
  const panel = element('panel');
  const target = element('target');
  const providerTargets = [element('claude-target'), element('gemini-target')];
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
    for (const providerTarget of providerTargets) {
      if (providerTarget.textContent !== data.target) providerTarget.textContent = data.target;
    }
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
  const apiMessages = {
    connected: '公式 API がキーを受け付けました。',
    'setup-required': '設定が必要です。承認済みの API キーをホストで設定してください。',
    'auth-rejected': '公式 API がキーを拒否しました。ホストでキーと権限を確認してください。',
    unavailable: 'API キーを確認できません。もう一度お試しください。',
  };

  const geminiAccountMessages = {
    'setup-required': 'ホストで確認用 CLI の設定が必要です。ログイン状態は未確認です。',
    'auth-required': 'CLI がログインの必要を報告しました。対象 Runner の同じ実行環境でログインしてください。',
    'account-verified': 'クォータ照会で Google アカウントの認証を確認しました。独立したログインと実行権限は未確認です。',
    'account-response-unverified': 'クォータ照会は終了しました。Google アカウントの認証は未確認です。',
    unavailable: 'Google Antigravity の認証状態を確認できません。',
  };

  for (const [name, mode] of [['gemini', 'account'], ['claude', 'api'], ['gemini', 'api']]) {
    const button = element(name + '-' + mode + '-check');
    const result = element(name + '-' + mode + '-result');
    const route = 'providers/' + name + (mode === 'api' ? '/api' : '');
    const messages = mode === 'api' ? apiMessages : geminiAccountMessages;
    const unavailable = mode === 'api' ? apiMessages.unavailable : '認証状態を取得できません。';
    button.addEventListener('click', async () => {
      if (hidden || panel.hidden || button.disabled) return;
      const revision = accessRevision;
      button.disabled = true;
      result.textContent = '確認中…';
      try {
        const { status: response, data } = await request(route);
        if (hidden || panel.hidden || revision !== accessRevision) return;
        if (response === 401 || response === 403 || response === 410) return denyAccess(response);
        result.textContent = response === 200 && data?.mode === mode && Object.hasOwn(messages, data.state)
          ? messages[data.state] : unavailable;
      } catch {
        if (!hidden && !panel.hidden && revision === accessRevision) result.textContent = unavailable;
      } finally {
        button.disabled = false;
      }
    });
  }

  for (const provider of ['claude', 'gemini']) {
    const command = element(provider + '-login-command');
    const button = element(provider + '-login-copy');
    const result = element(provider + '-login-copy-result');
    button.addEventListener('click', async () => {
      if (hidden || panel.hidden) return;
      const revision = accessRevision;
      let message;
      try {
        await window.navigator.clipboard.writeText(command.textContent);
        message = 'コマンドをコピーしました。';
      } catch {
        message = 'コマンドを選択してコピーしてください。';
      }
      if (!hidden && !panel.hidden && revision === accessRevision) result.textContent = message;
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
  #target, #return-address, .runner-target { overflow-wrap: anywhere; }
  .login-command { -webkit-user-select: text; user-select: text; }
  details { margin-block: .85rem; }
  summary { cursor: pointer; }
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
  <h2>ChatGPT アカウント</h2>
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
  <p>Claude と Gemini は、承認済みの対象 Runner と同じ実行環境（OS ユーザーとプロファイル、または専用 VM）で有効なログインを再利用します。作業ディレクトリを分けるだけなら再ログインは不要です。普段使う Windows ユーザーの資格情報を専用ユーザーや VM にコピーしないでください。</p>
  <section aria-labelledby="claude-heading">
    <h2 id="claude-heading">Claude</h2>
    <h3>Claude アカウント</h3>
    <p>対象 Runner <strong class="runner-target" id="claude-target"></strong></p>
    <p>まず対象 Runner の承認済み実行環境で <code>claude auth status</code> を実行し、Claude アカウントの状態を端末内で確認してください。出力は Hub に送らないでください。</p>
    <details>
      <summary>未ログイン・期限切れを確認した場合、または別のアカウントを選ぶ場合</summary>
      <p>対象 Runner の同じ実行環境で、本人が公式 Claude Code を使ってログインしてください。</p>
      <p><code class="login-command" id="claude-login-command">claude auth login</code></p>
      <button id="claude-login-copy" type="button">Claude のログインコマンドをコピー</button>
      <p id="claude-login-copy-result" role="status"></p>
    </details>
    <a class="official" href="https://code.claude.com/docs/en/cli-reference" target="_blank" rel="noopener noreferrer">Claude Code の公式 CLI リファレンスを開く</a>
    <p>ログイン状態とサブスクリプションは Hub では未確認です。確認できない場合は、未ログインと判断せず、端末で状態を確認してください。</p>
    <details>
      <summary>API キーで接続確認（任意）</summary>
      <p>ボタンを押すと、ホストで設定済みのキーを使い、Anthropic の公式 API にモデル一覧を問い合わせます。</p>
      <a href="https://platform.claude.com/keys/api-keys" target="_blank" rel="noopener noreferrer">Claude Console の API キー設定</a>
      <button id="claude-api-check" type="button">Claude API キーを確認</button>
      <p id="claude-api-result" role="status"></p>
    </details>
  </section>
  <section aria-labelledby="gemini-heading">
    <h2 id="gemini-heading">Gemini</h2>
    <h3>Google アカウント</h3>
    <p>対象 Runner <strong class="runner-target" id="gemini-target"></strong></p>
    <p>対象 Runner と同じ承認済み実行環境で照会が設定されていれば、まずクォータ照会で既存の認証を確認できます。照会できない場合や結果が不明な場合は、未ログインと判断せず、対象 Runner で状態を確認してください。</p>
    <button id="gemini-account-check" type="button">Google アカウントの認証状態を確認</button>
    <p id="gemini-account-result" role="status"></p>
    <details>
      <summary>未ログイン・期限切れを確認した場合、または別のアカウントを選ぶ場合</summary>
      <p>対象 Runner の同じ承認済み実行環境で公式 Antigravity CLI を使います。</p>
      <p><code class="login-command" id="gemini-login-command">agy acp --login</code></p>
      <button id="gemini-login-copy" type="button">Gemini のログインコマンドをコピー</button>
      <p id="gemini-login-copy-result" role="status"></p>
      <p>本人が公式のブラウザー画面で認証し、確認コードをコマンドを実行した端末に入力してください。資格情報、トークン、確認コードは Hub に入力しないでください。</p>
    </details>
    <a class="official" href="https://antigravity.google/docs/cli/acp/" target="_blank" rel="noopener noreferrer">Google Antigravity の公式 ACP 手順を開く</a>
    <p>以前の試行では作業用ディレクトリを分け、同じ Windows ユーザーの資格情報を再利用しました。独立したログインは未確認です。</p>
    <details>
      <summary>API キーで接続確認（任意）</summary>
      <p>ボタンを押すと、ホストで設定済みのキーを使い、Google の公式 API にモデル一覧を問い合わせます。</p>
      <a href="https://aistudio.google.com/apikey" target="_blank" rel="noopener noreferrer">Google AI Studio の API キー設定</a>
      <button id="gemini-api-check" type="button">Gemini API キーを確認</button>
      <p id="gemini-api-result" role="status"></p>
    </details>
  </section>
</section>
<noscript>この画面には JavaScript が必要です。</noscript>
</main><script>${script}</script></body></html>
`;
