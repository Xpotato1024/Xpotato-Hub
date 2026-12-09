import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { providerOnboardingRows, renderProviderOnboarding } from './provider-onboarding-status.mjs';

test('照会結果がなければ全社の導入状態と公式ログインの要否を未確認と表示する', () => {
  assert.deepEqual(providerOnboardingRows(), [
    { id: 'codex', name: 'Codex', installation: '未確認', officialLogin: '未確認' },
    { id: 'google-antigravity', name: 'Google Antigravity CLI', installation: '未確認', officialLogin: '未確認' },
    { id: 'anthropic', name: 'Claude Code', installation: '未確認', officialLogin: '未確認' },
  ]);
});

test('対象ごとに導入と公式ログインの根拠を使い、表示に必要な項目だけを返す', () => {
  const rows = providerOnboardingRows([
    { provider: 'anthropic', installation: 'missing', account: 'account-verified' },
    { provider: 'codex', installation: 'installed', account: 'account-verified' },
    { provider: 'google-antigravity', installation: 'installed', account: 'auth-required' },
  ]);
  assert.deepEqual(rows, [
    { id: 'codex', name: 'Codex', installation: '導入済み', officialLogin: '不要' },
    { id: 'google-antigravity', name: 'Google Antigravity CLI', installation: '導入済み', officialLogin: '必要', loginHint: '公式 CLI 側の操作が必要' },
    { id: 'anthropic', name: 'Claude Code', installation: '利用可能な CLI なし', officialLogin: '未確認' },
  ]);
});

test('ログインが必要な場合だけ案内し、Codex は同じ登録対象のログイン欄に案内する', () => {
  const target = { runnerId: 'runner-fixture', endpointId: 'device-fixture', profileId: 'profile-fixture' };
  const results = ['codex', 'google-antigravity', 'anthropic'].map(provider => ({
    provider, installation: 'installed', account: 'auth-required', loginHint: 'iPhone 認証完了',
  }));
  const group = { target, registration: 'active', results };
  const html = renderProviderOnboarding([group], target);
  assert.match(html, /<td>必要<br><small>この Runner の公式ログイン欄へ<\/small><\/td>/u);
  assert.match(html, /<td>必要<br><small>公式 CLI 側の操作が必要<\/small><\/td>/u);
  assert.match(html, /<td>必要<br><small>公式 CLI で状態を確認<\/small><\/td>/u);
  assert.doesNotMatch(html, /iPhone|認証完了/u);
  for (const field of ['runnerId', 'endpointId', 'profileId']) {
    assert.doesNotMatch(renderProviderOnboarding([group], { ...target, [field]: 'other' }), /公式ログイン欄へ|id="management-codex-login"/u);
  }
  for (const registration of ['unknown', 'revoked', 'expired']) {
    assert.doesNotMatch(renderProviderOnboarding([{ ...group, registration }], target), /公式ログイン欄へ|公式 CLI 側の操作が必要|公式 CLI で状態を確認/u);
  }
});

test('認証結果を判定できない場合も、確認できた導入状態は表示する', () => {
  for (const account of ['unknown', 'auth-rejected', undefined]) {
    const [row] = providerOnboardingRows([{ provider: 'codex', installation: 'installed', account }]);
    assert.equal(row.installation, '導入済み', account);
    assert.equal(row.officialLogin, '未確認', account);
    assert.equal(row.loginHint, undefined, account);
  }
});

test('拒否、照会失敗、導入計画、根拠の不足や重複を確定状態として扱わない', () => {
  for (const results of [
    [{ provider: 'codex', installation: 'unknown' }],
    [{ provider: 'codex', state: 'setup-plan', cli: 'reused' }],
    [{ provider: 'codex', account: 'account-verified' }],
    [{ provider: 'other', installation: 'installed', account: 'account-verified' }],
    [{ provider: 'codex', installation: 'missing' }, { provider: 'codex', installation: 'installed' }],
  ]) {
    assert.deepEqual(providerOnboardingRows(results), providerOnboardingRows());
  }
});

test('失効・期限切れの登録は既定で開いた disclosure に表示し、以前の観測を描画しない', () => {
  const target = { runnerId: 'runner-fixture', endpointId: 'device-fixture', profileId: 'profile-fixture' };
  const results = [{ provider: 'codex', installation: 'installed', account: 'account-verified' }];
  for (const [registration, label] of [['revoked', '失効'], ['expired', '期限切れ']]) {
    const html = renderProviderOnboarding([{ target, registration, results }]);
    // Native summary toggles this details element. Its two captions stay outside
    // the collapsible content, while the identity and badge are inside it.
    assert.match(html, /^<details class="management-details management-provider-inactive" open>\s*<summary>/u);
    const [, summary, body] = html.match(/<summary>(.+)<\/summary>\s*(.+)\s*<\/details>$/u);
    assert.ok(summary.includes(`class="management-provider-hide">${label}の Runner を隠す</span>`));
    assert.ok(summary.includes(`class="management-provider-show">非表示の Runner を表示 (${target.runnerId})</span>`));
    assert.match(body, /端末 device-fixture \/ プロファイル profile-fixture \/ Runner runner-fixture/u);
    assert.ok(body.includes(`class="management-registration">${label}</span>`));
    assert.doesNotMatch(html, /公式ログイン|導入済み|不要/u);
  }
  const active = renderProviderOnboarding([{ target, registration: 'active', results }]);
  assert.match(active, /<td>導入済み<\/td><td>不要<\/td>/u);
  assert.doesNotMatch(active, /<details|失効|期限切れ/u);
  const unknown = renderProviderOnboarding([]);
  assert.match(unknown, /照会対象の登録情報を確認できません。/u);
  assert.doesNotMatch(unknown, /<details|失効|期限切れ|runner-fixture/u);
});

test('同じ端末・プロファイルの Runner を折りたたみ時の操作名で区別できる', () => {
  const html = renderProviderOnboarding(['runner-a', 'runner-b'].map(runnerId => ({
    target: { runnerId, endpointId: 'device-fixture', profileId: 'profile-fixture' },
    registration: 'revoked',
  })));
  const captions = Array.from(html.matchAll(/<span class="management-provider-show">([^<]+)<\/span><\/summary>/gu), ([, caption]) => caption);
  assert.deepEqual(captions, ['非表示の Runner を表示 (runner-a)', '非表示の Runner を表示 (runner-b)']);
});

test('折りたたむと再表示、開くと非表示の操作名を表示する', async () => {
  const css = await readFile(new URL('../../public/style.css', import.meta.url), 'utf8');
  assert.match(css, /\.management-provider-inactive\[open\] \.management-provider-show,\s*\.management-provider-inactive:not\(\[open\]\) \.management-provider-hide\s*\{\s*display: none;\s*\}/u);
});
