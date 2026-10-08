const stamp = '2000-01-01T00:00:00.000Z';
const task = (id, project, title, patch = {}) => ({ id, project, title, status: '未確認', nextAction: '架空サンプルの確認', owner: 'サンプル担当', deadline: null, updatedAt: stamp, verifiedAt: stamp, sourceUrl: null, progressThread: null, progressRef: null, notes: 'テスト用の架空データです', completionNote: '', ...patch });
export const seed = { schemaVersion: 1, revision: 1, seededAt: stamp, updatedAt: stamp, sourceNote: 'テスト用の架空データ。個人原本ではありません。', sourceThread: null, tasks: [
  task('demo-unknown', '授業', '統計のサンプル'),
  task('demo-formal', '計画', '正式期限のサンプル', { deadline: { kind: '正式', date: '2020-02-01', label: '架空の期限' } }),
  task('demo-goal', '計画', '自主目標のサンプル', { deadline: { kind: '自主目標', date: '2020-01-01', label: '架空の目標' } }),
  task('demo-candidate', '予定', '候補日のサンプル', { deadline: { kind: '候補', date: null, label: '日付未確認の架空候補' } }),
  task('demo-measure', '計測', '作業中のサンプル', { status: '作業中' }),
  task('demo-done', '参考', '完了のサンプル', { status: '完了', completionNote: '架空の受入記録' })
], history: [] };
