// 架空データだけを生成する。runtime原本・設定・接続先は参照しない。
export const fixtureClock = '2026-10-08T00:00:00.000Z';
const stamp = '2026-10-01T00:00:00.000Z';
const task = (id, patch = {}) => ({
  id, project: '架空の計画', title: `確認項目 ${id}`, status: '本人待ち',
  nextAction: '架空の資料を確認して次の担当へ伝える', owner: '架空担当A', deadline: null,
  updatedAt: stamp, verifiedAt: '2026-10-07T00:00:00.000Z', sourceUrl: null,
  progressThread: null, progressRef: null, notes: '個人データを含まない架空の条件です。', completionNote: '', ...patch
});
export function readabilityFixture() {
  const tasks = Array.from({ length: 8 }, (_, i) => task(`owner-${i}`, {
    deadline: i < 4 ? { kind: i % 2 ? '自主目標' : '正式', date: `2026-10-${String(7 + i).padStart(2, '0')}`, label: '架空の提出・確認日' } : null,
    verifiedAt: i === 2 ? stamp : i === 3 ? null : '2026-10-07T00:00:00.000Z'
  }));
  tasks.push(task('long-text', {
    project: '架空の長いプロジェクト名と条件'.repeat(3), title: '改行のない長い参照'.repeat(12),
    nextAction: '長い次の行動と確認条件を省略せず表示する。'.repeat(8) + 'UNBROKEN'.repeat(12),
    owner: '架空の複数担当と確認窓口'.repeat(4), verifiedAt: null,
    deadline: { kind: '候補', date: null, label: '年も日付も確認前の架空候補' },
    sourceUrl: 'https://example.invalid/' + 'long-path-'.repeat(18),
    progressRef: { taskId: 'fixture-task', taskLabel: '架空参照', slackWorkspace: 'fixture', slackChannel: 'fixture-channel', slackRoot: 'fixture-root' }
  }));
  for (const [i, status] of ['判断待ち', '未確認', '作業中', '準備済', '保留', '稼働中', '完了'].entries()) {
    tasks.push(task(`status-${i}`, { project: '架空の検証', status, verifiedAt: status === '未確認' ? null : stamp, completionNote: status === '完了' ? '架空の受入根拠' : '' }));
  }
  const stages = ['ready', 'claimed', 'running', 'waiting', 'verification', 'failed', 'accepted', 'recovery', 'approval'];
  const items = stages.map((stage, i) => {
    const t = task(`run-${stage}`, { project: '架空の実行', status: '作業中' }); tasks.push(t);
    const run = ['ready', 'approval'].includes(stage) ? null : {
      id: `fixture-run-${i}`, fence: 1, actor: { id: 'local-owner', kind: 'human' }, environment: 'local-future',
      scope: '架空DBのみ', approvalRef: 'synthetic-only', startedAt: stamp,
      leaseUntil: stage === 'recovery' ? stamp : '2030-01-01T00:00:00.000Z',
      sessionRef: { id: `fixture-session-${i}`, url: null }, progress: [{ at: stamp, summary: '架空の進捗' }],
      result: ['verification', 'failed', 'accepted'].includes(stage) ? { outcome: stage === 'failed' ? 'failed' : 'success', summary: '架空の結果と残る条件', evidenceUrls: ['https://example.invalid/evidence'], at: stamp } : null,
      reconciledAt: null, ...(stage === 'accepted' ? { review: { at: stamp, proof: '架空の本人確認', actorId: 'local-owner' } } : {})
    };
    return { taskId: t.id, state: ['recovery'].includes(stage) ? 'running' : stage === 'approval' ? 'waiting' : stage,
      environment: 'local-future', authorizedKinds: ['human'], scope: '架空DBのみ。外部処理を許可しない',
      approvalRef: stage === 'approval' ? null : 'synthetic-only', executionApproved: stage !== 'approval',
      nextAction: t.nextAction, waiting: stage === 'waiting' ? { kind: 'connection', reason: '架空の接続待ち。実行許可の有無とは別です' } : stage === 'approval' ? { kind: 'approval', reason: '架空の実行許可は未確認' } : ['verification', 'failed'].includes(stage) ? { kind: 'verification', reason: '架空の結果と根拠を本人が確認する' } : null,
      updatedAt: stamp, runs: run ? [run] : [] };
  });
  return { schemaVersion: 1, revision: 1, seededAt: stamp, updatedAt: stamp,
    sourceNote: '可読性QA専用の架空データ。個人原本・履歴・設定のコピーではありません。', sourceThread: null,
    tasks, history: [], workflow: { version: 1, items, commands: [], events: [] } };
}
