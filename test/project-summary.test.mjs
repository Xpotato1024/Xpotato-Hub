import test from 'node:test';
import assert from 'node:assert/strict';
import { projectSummaries } from '../public/model.mjs';
test('project summaries: unknown is open; mixed statuses are reported without an inferred aggregate state', () => {
  const rows = [
    { project:'A',status:'未確認',nextAction:'提出履歴を確認' },
    { project:'A',status:'完了',nextAction:'根拠を保持' },
    { project:'A',status:'判断待ち',nextAction:'条件を判断' },
    { project:'B',status:'完了',nextAction:'提出済み' }
  ];
  const before=structuredClone(rows), result=projectSummaries(rows);
  assert.equal(result[0].open,2);assert.equal(result[0].total,3);
  assert.equal(result[0].counts['未確認'],1);assert.equal(result[0].counts['判断待ち'],1);assert.equal(result[0].counts['完了'],1);
  assert.equal(result[0].nextAction,'提出履歴を確認');
  assert.equal(result[1].open,0);assert.equal(result[1].nextAction,null);
  assert.deepEqual(rows,before);
  assert.equal(Object.hasOwn(result[0],'priority'),false);assert.equal(Object.hasOwn(result[0],'status'),false);
});
