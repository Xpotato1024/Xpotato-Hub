import { adviseAssignments } from '../local-hub/domain/assignment-advisor.mjs';

const nowMs = 1_800_000_000_000;
const target = { projectId: 'handbook', repoId: 'example/handbook', revision: 'draft-1', scope: 'docs', intent: 'guide-update' };
const labels = {
  '01-intro': '導入手順の実装', '02-recovery': '復旧手順の実装',
  '03-research': '別案の調査', '04-review': '既存の変更のレビュー'
};
const reasons = {
  capability: '役割に未対応', permission: '対象リポジトリの登録権限なし', capacity: 'この提示で使える空き枠なし',
  'review-conflict': '元の実装者'
};

function agent(id, roles, estimatedMinutes, repoId = target.repoId) {
  return {
    id, roles, estimatedMinutes, permissions: roles.map(role => ({ projectId: target.projectId, repoId, role })),
    status: 'active', heartbeatMs: nowMs - 5_000, capacity: 1, inUse: 0
  };
}

export function assignmentPreview() {
  const taskIds = Object.keys(labels);
  const tasks = taskIds.map((id, index) => {
    const role = ['implement', 'implement', 'research', 'review'][index];
    return {
      id, role, ...target, status: 'planned', dependencyIds: index < 2 ? ['outline'] : [],
      plan: { ...target, taskId: id, role, executionApproved: true, approvalRef: `fixture-plan/${id}`, intentRef: 'fixture-request' },
      ...(role === 'review' ? { originalImplementerIds: ['momo'] } : {})
    };
  });
  tasks.push({
    id: 'outline', status: 'completed', revision: 'outline-1', dependencyIds: [],
    evaluation: { status: 'completed', revision: 'outline-1', evidenceRef: 'fixture-outline-evaluation' }
  });
  const result = adviseAssignments({
    nowMs, taskIds, tasks, requestedBy: { kind: 'dot', id: 'fixture-dot' },
    agents: [
      agent('momo', ['implement', 'review'], { implement: 15, review: 5 }),
      agent('nori', ['implement'], { implement: 20 }),
      agent('sora', ['review'], { review: 10 }),
      agent('yuki', ['research'], { research: 10 }, 'example/other')
    ]
  });
  const lines = ['Dot の担当候補（合成シナリオ）', '目次の完了評価を確認済み。導入手順と復旧手順は互いに依存しません。'];
  for (const row of result.recommendations) {
    const proposal = row.agentId ? `${row.agentId}（本人見積もり ${row.estimatedMinutes} 分）` : '候補なし';
    const excluded = row.candidates.filter(candidate => candidate.reason !== 'eligible')
      .map(candidate => `${candidate.agentId} は${reasons[candidate.reason]}`).join('、');
    const next = row.role === 'review' ? '本人が独立性とレビュー対象版を確認する。'
      : row.agentId ? '本人が担当候補と現時点の空き枠を確認する。'
      : '本人が対象リポジトリに登録権限のある調査担当を確認する。';
    lines.push(`${labels[row.taskId]} → ${proposal}`, `  除外理由　${excluded}`, `  次の行動　${next}`);
  }
  return lines.join('\n');
}

if (import.meta.main) console.log(assignmentPreview());
