const providers = [
  { id: 'codex', name: 'Codex', loginHint: 'この Runner の公式ログイン欄へ' },
  { id: 'google-antigravity', name: 'Google Antigravity CLI', loginHint: '公式 CLI 側の操作が必要' },
  { id: 'anthropic', name: 'Claude Code', loginHint: '公式 CLI で状態を確認' },
];

export const providerIds = Object.freeze(providers.map(({ id }) => id));

/**
 * 設定画面用の表示行を作る。入力には、呼び出し元が権限を確認した
 * 対象端末・プロファイルに対する既存の Runner セットアップ結果だけを使う。
 * 照会経路がない場合や結果を破棄した場合は、入力を省略する。
 * @param {ReadonlyArray<{provider: string, installation: string, account: string}>} results
 */
export function providerOnboardingRows(results = []) {
  return providers.map(({ id, name, loginHint }) => {
    const matches = results.filter(result => result.provider === id);
    const result = matches.length === 1 ? matches[0] : undefined;
    let installation = '未確認';
    let officialLogin = '未確認';

    if (result?.installation === 'missing') {
      installation = '利用可能な CLI なし';
    } else if (result?.installation === 'installed') {
      installation = '導入済み';
      if (result.account === 'account-verified') officialLogin = '不要';
      if (result.account === 'auth-required') officialLogin = '必要';
    }

    return { id, name, installation, officialLogin, ...(result?.installation === 'installed' && result.account === 'auth-required' ? { loginHint } : {}) };
  });
}

// Called with IDs validated by the Hub.
export function renderCodexLoginForm(target, { authenticatedIngress = false } = {}) {
  return `<div id="management-codex-login" data-runner-id="${target.runnerId}" data-endpoint-id="${target.endpointId}" data-profile-id="${target.profileId}">
  ${authenticatedIngress ? '' : `<form id="management-codex-owner">
    <label>所有者キー <input type="password" required pattern="[a-f0-9]{64}" maxlength="64" autocomplete="off"></label>
    <button type="submit">所有者を確認</button>
  </form>`}
  <form id="management-codex-start" hidden>
    <button type="submit" disabled>この Runner で Codex にログイン</button>
  </form>
  <p role="status"></p>
  <p hidden><a href="https://auth.openai.com/codex/device" target="_blank" rel="noopener noreferrer">Codex の公式確認ページ</a>
    コード <code></code></p>
</div>`;
}

export function renderProviderOnboarding(targets, codexLoginTarget) {
  const groups = targets.length ? targets : [{ results: [] }];
  return groups.map(({ target, registration, results, approvals }) => {
    // Hub が登録 ID の文字種を検証してから呼び出す。
    const heading = target
      ? `<h3>端末 ${target.endpointId} / プロファイル ${target.profileId} / Runner ${target.runnerId}</h3>`
      : '<p>照会対象の登録情報を確認できません。</p>';
    if (target && (registration === 'revoked' || registration === 'expired')) {
      const label = registration === 'revoked' ? '失効' : '期限切れ';
      return `<details class="management-details management-provider-inactive" open>
  <summary><span class="management-provider-hide">${label}の Runner を隠す</span><span class="management-provider-show">非表示の Runner を表示 (${target.runnerId})</span></summary>
  <div class="management-details-body">${heading}<span class="management-registration">${label}</span></div>
</details>`;
    }
    const login = target && registration === 'active' && codexLoginTarget && ['runnerId', 'endpointId', 'profileId'].every(
      field => target[field] === codexLoginTarget[field],
    ) ? renderCodexLoginForm(target) : '';
    const rows = providerOnboardingRows(results).map(({ id, name, installation, officialLogin, loginHint }) => {
      let approval = '';
      if (registration === 'active') {
        const { setup, account } = approvals?.[id] ?? {};
        let caption = '';
        if (setup === true && account === true) caption = 'セットアップと認証確認の承認あり';
        else if (setup === true) caption = 'CLI セットアップの承認あり';
        else if (account === true) caption = 'アカウント状態確認の承認あり';
        if (caption) approval = `<br><small>${caption}</small>`;
      }
      const hint = loginHint && registration === 'active' && (id !== 'codex' || login)
        ? `<br><small>${loginHint}</small>` : '';
      return `<tr><th scope="row">${name}${approval}</th><td>${installation}</td><td>${officialLogin}${hint}</td></tr>`;
    }).join('');
    return `${heading}<table><thead><tr><th scope="col">プロバイダー</th><th scope="col">CLI の導入</th><th scope="col">公式ログイン</th></tr></thead><tbody>${rows}</tbody></table>${login}`;
  }).join('');
}
