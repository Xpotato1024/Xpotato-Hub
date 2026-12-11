import { createHash, randomUUID } from 'node:crypto';

export const environments = ['LLM-01', 'cloud-existing', 'local-future'];
export const kinds = ['human', 'dot', 'agent'];
export const states = ['ready', 'claimed', 'running', 'waiting', 'verification', 'failed', 'accepted'];
export const waits = ['approval', 'connection', 'verification', 'other'];
export const pilotWaitingReason = '\u5b9f\u884c\u8a3c\u8de1\u306e\u7167\u5408\u5f85\u3061';
export const pilotVerifiedReason = '本人確認待ち';
export const localHuman = Object.freeze({ id: 'local-owner', kind: 'human', taskIds: '*' });
export function fail(message, status = 400) { throw Object.assign(new Error(message), { status }); }
export const canonical = value => JSON.stringify(value, (_, v) => v && typeof v === 'object' && !Array.isArray(v) ? Object.fromEntries(Object.keys(v).sort().map(k => [k, v[k]])) : v);
export const digest = value => createHash('sha256').update(canonical(value)).digest('hex');
const nonempty = (value, max = 2000) => typeof value === 'string' && value.trim().length > 0 && value.length <= max;
const id = value => typeof value === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9_.:-]{1,99}$/.test(value);
const iso = value => typeof value === 'string' && Number.isFinite(Date.parse(value)) && /Z$/.test(value);
export function authorize(actor, taskId) {
  if (!actor || !id(actor.id) || !kinds.includes(actor.kind) || !(actor.taskIds === '*' || Array.isArray(actor.taskIds) && actor.taskIds.includes(taskId))) fail('このtaskへの権限がありません', 403);
}
export function ensureWorkflow(data) {
  return data.workflow ??= { version: 1, items: [], commands: [], events: [] };
}
export function executionState(item, now = Date.now()) {
  if (!item) return 'unregistered';
  const run = item.runs.at(-1);
  if (run && !run.result && !run.reconciledAt && Date.parse(run.leaseUntil) <= now) return 'recovery';
  return item.state;
}
export function validateWorkflow(data) {
  const w = data.workflow;
  if (w === undefined) return;
  if (!w || w.version !== 1 || !['items', 'commands', 'events'].every(k => Array.isArray(w[k]))) fail('実行台帳の形式が不正です');
  if (w.items.length > data.tasks.length || w.commands.length > 10000 || w.events.length > 10000) fail('実行台帳の上限を超えています');
  const seen = new Set(), events = new Set(), commands = new Set();
  for (const item of w.items) { if (seen.has(item.taskId)) fail('実行task ID重複'); seen.add(item.taskId); }
  const snapshots = data.history.flatMap(h => h.executionAfter ? [h.executionBefore, h.executionAfter].filter(Boolean) : []);
  for (const item of [...w.items, ...snapshots]) {
    if (!data.tasks.some(t => t.id === item.taskId) || !states.includes(item.state) || !environments.includes(item.environment) || !iso(item.updatedAt) || !Array.isArray(item.runs) || !Array.isArray(item.authorizedKinds) || !item.authorizedKinds.length || item.authorizedKinds.some(k => !kinds.includes(k)) || typeof item.executionApproved !== 'boolean' || !nonempty(item.scope) || !nonempty(item.nextAction) || !(item.waiting === null || waits.includes(item.waiting?.kind) && nonempty(item.waiting?.reason)) || item.executionApproved && !nonempty(item.approvalRef)) fail('実行項目の形式が不正です');
    const runIds = new Set();
    for (const run of item.runs) {
      if (!id(run.id) || runIds.has(run.id) || !id(run.actor?.id) || !kinds.includes(run.actor?.kind) || !Number.isSafeInteger(run.fence) || run.fence < 1 || !iso(run.startedAt) || !iso(run.leaseUntil) || !Array.isArray(run.progress)) fail('runの形式が不正です');
      runIds.add(run.id);
      for (const p of run.progress) if (!iso(p.at) || !nonempty(p.summary)) fail('進捗の形式が不正です');
      if (run.sessionRef && (!nonempty(run.sessionRef.id, 200) || run.sessionRef.url && !safeUrl(run.sessionRef.url))) fail('session参照の形式が不正です');
      if (run.result && (!['success', 'failed', 'cancelled'].includes(run.result.outcome) || !iso(run.result.at) || !nonempty(run.result.summary) || !Array.isArray(run.result.evidenceUrls) || run.result.evidenceUrls.some(u=>!safeUrl(u)))) fail('結果の形式が不正です');
      if (run.reconciledAt && (!iso(run.reconciledAt) || !nonempty(run.reconciliation?.proof) || typeof run.reconciliation?.retry !== 'boolean')) fail('回復履歴の形式が不正です');
      if (run.review && (!iso(run.review.at) || !nonempty(run.review.proof))) fail('本人確認履歴の形式が不正です');
    }
  }
  for (const c of w.commands) {
    const key = `${c.actorId}/${c.commandId}`;
    if (!id(c.actorId) || !id(c.commandId) || commands.has(key) || !/^[a-f0-9]{64}$/.test(c.hash) || !Number.isSafeInteger(c.revision)) fail('command履歴の形式が不正です');
    commands.add(key);
  }
  for (const e of w.events) {
    if (!id(e.eventId) || events.has(e.eventId) || !['hub.task.changed', 'hub.execution.changed'].includes(e.name) || !iso(e.timestamp) || !data.tasks.some(t => t.id === e.data?.taskId) || !Number.isSafeInteger(e.data?.revision)) fail('event履歴の形式が不正です');
    events.add(e.eventId);
  }
}
export function appendEvent(data, name, taskId, at, operation, actorId) {
  const task = data.tasks.find(t => t.id === taskId);
  const event = { eventId: `evt_${randomUUID()}`, name, timestamp: at, data: { taskId, project: task.project, revision: data.revision, operation, actorId }, cursor: null };
  ensureWorkflow(data).events.push(event);
  return event;
}
const keys = {
  register: ['environment', 'authorizedKinds', 'scope', 'approvalRef', 'executionApproved', 'nextAction'],
  plan: ['environment', 'authorizedKinds', 'scope', 'approvalRef', 'executionApproved', 'nextAction', 'waiting'],
  claim: ['leaseMs'], progress: ['runId', 'fence', 'summary', 'sessionRef', 'waiting', 'leaseMs'],
  result: ['runId', 'fence', 'outcome', 'summary', 'evidenceUrls', 'nextAction'],
  reconcile: ['proof', 'retry', 'nextAction'], accept: ['proof']
};
export function validateCommand(request) {
  if (!request || typeof request !== 'object' || Array.isArray(request) || !keys[request.operation] || !id(request.commandId) || !Number.isSafeInteger(request.revision) || !nonempty(request.taskId, 80) || !nonempty(request.reason) || Object.keys(request).some(k => !['operation', 'commandId', 'revision', 'taskId', 'reason', ...keys[request.operation]].includes(k))) fail('commandの形式・項目が不正です');
}
function planning(item, request) {
  for (const key of keys.plan) if (key in request) item[key] = structuredClone(request[key]);
  if (!environments.includes(item.environment) || !Array.isArray(item.authorizedKinds) || !item.authorizedKinds.length || item.authorizedKinds.some(k => !kinds.includes(k)) || typeof item.executionApproved !== 'boolean' || !nonempty(item.scope) || !nonempty(item.nextAction) || !nonempty(item.approvalRef || '未承認')) fail('環境・担当種別・範囲・次actionを指定してください');
  if (item.executionApproved && !nonempty(item.approvalRef)) fail('実行許可の根拠を明示してください');
  if (item.waiting !== null && (!waits.includes(item.waiting?.kind) || !nonempty(item.waiting.reason))) fail('待ち理由を指定してください');
  if (!item.executionApproved) item.waiting = { kind: 'approval', reason: '実行範囲と接続先の承認待ち' };
  item.state = item.waiting ? 'waiting' : 'ready';
}
function lease(request) {
  const ms = request.leaseMs ?? 300000;
  if (!Number.isInteger(ms) || ms < 30000 || ms > 3600000) fail('leaseMsは30秒〜1時間');
  return ms;
}
function safeUrl(value) {
  try { const u = new URL(value); return ['https:', 'http:'].includes(u.protocol) && !u.username && !u.password && value.length <= 2000; } catch { return false; }
}
function ownedRun(item, request, actor, now) {
  const run = item.runs.at(-1);
  if (!run || run.id !== request.runId || run.fence !== request.fence || run.actor.id !== actor.id || run.actor.kind !== actor.kind) fail('run所有者またはfenceが一致しません', 403);
  if (Object.hasOwn(actor, 'allowedEnvironments') && run.environment !== item.environment) fail('runと実行項目の環境が一致しません', 403);
  if (run.result || run.reconciledAt || Date.parse(run.leaseUntil) <= now) fail('runは閉じたか期限切れです。自動再実行せず本人が回復確認してください', 409);
  return run;
}
// Pure mutation: called only inside store.transaction by UI and MCP alike.
// In-process evidence path only. API input cannot construct the token.
export const registeredRunnerResultAuthority = Symbol('registered-runner-result-authority');
export function applyCommand(data, request, actor, now = new Date(), evidenceAuthority) {
  validateCommand(request); authorize(actor, request.taskId);
  const w = ensureWorkflow(data), hash = digest(request);
  const replay = w.commands.find(c => c.actorId === actor.id && c.commandId === request.commandId);
  if (replay) {
    if (replay.hash !== hash) fail('同じcommandIdに異なる内容は指定できません', 409);
    return { replay: true, receipt: replay };
  }
  if (request.revision !== data.revision) fail('古いrevisionです。再読込して新しいcommandIdで明示操作してください', 409);
  const task = data.tasks.find(t => t.id === request.taskId);
  if (!task) fail('taskが見つかりません', 404);
  let item = w.items.find(i => i.taskId === task.id);
  const before = item ? structuredClone(item) : null, at = now.toISOString();
  const humanOnly = ['register', 'plan', 'reconcile', 'accept'];
  if (humanOnly.includes(request.operation) && actor.kind !== 'human') fail('本人による明示操作が必要です', 403);
  if (request.operation === 'register') {
    if (item) fail('すでに実行台帳へ登録されています', 409);
    item = { taskId: task.id, state: 'waiting', environment: request.environment, authorizedKinds: request.authorizedKinds, scope: request.scope, approvalRef: null, executionApproved: false, nextAction: task.nextAction, waiting: null, updatedAt: at, runs: [] };
    planning(item, request); w.items.push(item);
  } else {
    if (!item) fail('実行台帳への明示登録が必要です', 409);
    if (['claim', 'progress', 'result'].includes(request.operation) &&
        Object.hasOwn(actor, 'allowedEnvironments') &&
        (!Array.isArray(actor.allowedEnvironments) || !actor.allowedEnvironments.includes(item.environment))) {
      fail('この実行環境への権限がありません', 403);
    }
    if (request.operation === 'plan') {
      if (!['ready', 'waiting'].includes(executionState(item, now.getTime())) || item.runs.at(-1) && !item.runs.at(-1).result && !item.runs.at(-1).reconciledAt) fail('活動中runの計画は変更できません。回復確認が必要です', 409);
      planning(item, request);
    } else if (request.operation === 'claim') {
      if (task.status === '完了' || executionState(item, now.getTime()) !== 'ready' || !item.executionApproved || !item.authorizedKinds.includes(actor.kind)) fail('claimできる状態・許可ではありません', 409);
      item.runs.push({ id: `run_${randomUUID()}`, fence: item.runs.length + 1, actor: { id: actor.id, kind: actor.kind }, environment: item.environment, scope: item.scope, approvalRef: item.approvalRef, startedAt: at, leaseUntil: new Date(now.getTime() + lease(request)).toISOString(), sessionRef: null, progress: [], result: null, reconciledAt: null });
      item.state = 'claimed'; item.waiting = null;
    } else if (request.operation === 'progress') {
      const run = ownedRun(item, request, actor, now.getTime());
      if (!nonempty(request.summary) || request.waiting !== undefined && request.waiting !== null && (!waits.includes(request.waiting?.kind) || !nonempty(request.waiting?.reason))) fail('進捗と待ち理由の形式が不正です');
      if (request.sessionRef !== undefined) {
        if (!request.sessionRef || Object.keys(request.sessionRef).some(k => !['id', 'url'].includes(k)) || !nonempty(request.sessionRef.id, 200) || request.sessionRef.url && !safeUrl(request.sessionRef.url)) fail('session参照の形式が不正です');
        run.sessionRef = structuredClone(request.sessionRef);
      }
      run.progress.push({ at, summary: request.summary });
      run.leaseUntil = new Date(now.getTime() + lease(request)).toISOString();
      item.waiting = request.waiting ?? null; item.state = item.waiting ? 'waiting' : 'running';
    } else if (request.operation === 'result') {
      const run = ownedRun(item, request, actor, now.getTime());
      if (w.registeredGitHandoffs?.some(row => {
        const b = row.packet?.binding;
        return b?.taskId === task.id && b.runId === run.id && b.fence === run.fence;
      }) && evidenceAuthority !== registeredRunnerResultAuthority) fail('登録Runnerの検証済み結果が必要です', 403);
      if (!['success', 'failed', 'cancelled'].includes(request.outcome) || !nonempty(request.summary) || !Array.isArray(request.evidenceUrls) || request.evidenceUrls.length > 20 || request.evidenceUrls.some(u => !safeUrl(u)) || !nonempty(request.nextAction)) fail('結果・根拠URL・次actionを指定してください');
      run.result = { outcome: request.outcome, summary: request.summary, evidenceUrls: request.evidenceUrls, at };
      item.nextAction = request.nextAction;
      item.state = request.outcome === 'success' ? 'verification' : 'failed';
      item.waiting = { kind: 'verification', reason: request.outcome === 'success' ? (Object.hasOwn(run, 'canonicalEvidence') && !run.canonicalEvidence?.receipt ? pilotWaitingReason : '結果を本人が確認するまで業務完了にはしません') : '失敗・中止の原因確認。自動再実行はしません' };
    } else if (request.operation === 'reconcile') {
      if (!['recovery', 'failed', 'waiting', 'claimed', 'running', 'verification'].includes(executionState(item, now.getTime())) || !nonempty(request.proof) || typeof request.retry !== 'boolean' || !nonempty(request.nextAction)) fail('回復確認の証拠・再試行判断・次actionが必要です', 409);
      const run = item.runs.at(-1);
      if (run) { run.reconciledAt = at; run.reconciliation = { proof: request.proof, retry: request.retry, actorId: actor.id }; }
      item.nextAction = request.nextAction;
      item.state = request.retry && item.executionApproved ? 'ready' : 'waiting';
      item.waiting = item.state === 'ready' ? null : { kind: 'approval', reason: '回復確認済み。次の実行は本人の明示判断待ち' };
    } else if (request.operation === 'accept') {
      const run = item.runs.at(-1);
      if (item.state !== 'verification' || !run?.result || !nonempty(request.proof)) fail('提出結果の確認と根拠が必要です', 409);
      if (Object.hasOwn(run, 'canonicalEvidence')) {
        const marker = run.canonicalEvidence, receipt = marker?.receipt;
        const resultReceipt = w.commands.find(c => c.operation === 'result' && c.taskId === task.id &&
          c.runId === run.id && c.fence === run.fence && c.actorId === run.actor.id && c.at === run.result.at);
        if (!Number.isSafeInteger(marker?.acceptUntil) || now.getTime() >= marker.acceptUntil ||
            !Number.isFinite(Date.parse(run.leaseUntil)) || now.getTime() >= Date.parse(run.leaseUntil) ||
            receipt?.status !== 'verified-for-review' || receipt.resultDigest !== digest(run.result) ||
            !resultReceipt || receipt.resultReceiptDigest !== digest(resultReceipt)) fail('現行試行の証跡照合が必要です', 409);
      }
      run.review = { at, proof: request.proof, actorId: actor.id };
      item.state = 'accepted'; item.waiting = null;
    }
  }
  item.updatedAt = at;
  const run = item.runs.at(-1);
  const receipt = { actorId: actor.id, commandId: request.commandId, hash, revision: data.revision + 1, at, taskId: task.id, operation: request.operation, runId: run?.id ?? null, fence: run?.fence ?? null };
  w.commands.push(receipt);
  return { replay: false, receipt, before, after: structuredClone(item) };
}
