import assert from 'node:assert/strict';
import test from 'node:test';
import { providerOnboardingRows } from './provider-onboarding-status.mjs';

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
    { id: 'google-antigravity', name: 'Google Antigravity CLI', installation: '導入済み', officialLogin: '必要' },
    { id: 'anthropic', name: 'Claude Code', installation: '利用可能な CLI なし', officialLogin: '未確認' },
  ]);
});

test('認証結果を判定できない場合も、確認できた導入状態は表示する', () => {
  for (const account of ['unknown', 'auth-rejected', undefined]) {
    const [row] = providerOnboardingRows([{ provider: 'codex', installation: 'installed', account }]);
    assert.equal(row.installation, '導入済み', account);
    assert.equal(row.officialLogin, '未確認', account);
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
