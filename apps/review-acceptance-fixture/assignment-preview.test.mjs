import assert from 'node:assert/strict';
import test from 'node:test';
import { assignmentPreview } from './assignment-preview.mjs';

test('shows parallel proposals, missing permission and an independent reviewer with next actions', () => {
  const output = assignmentPreview();
  assert.match(output, /目次の完了評価を確認済み。導入手順と復旧手順は互いに依存しません。/);
  assert.match(output, /導入手順の実装 → momo.+15 分/);
  assert.match(output, /復旧手順の実装 → nori.+20 分）\n.*momo はこの提示で使える空き枠なし/);
  assert.match(output, /別案の調査 → 候補なし\n.*yuki は対象リポジトリの登録権限なし\n.*次の行動/);
  assert.match(output, /既存の変更のレビュー → sora.+10 分）\n.*momo は元の実装者.*\n.*次の行動/);
  assert.equal((output.match(/次の行動/g) ?? []).length, 4);
});
