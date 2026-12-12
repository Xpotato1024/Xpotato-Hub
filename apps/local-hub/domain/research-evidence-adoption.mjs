import { bindResearchAggregate } from '../../../packages/hub-contracts/research-evidence-summary.mjs';
import { applyCommand, digest, fail } from './workflow.mjs';
import { localProjectId, transaction } from '../storage/store.mjs';

const profile = 'research-evidence-summary-v1';
const summary = '指定された研究サブタスクのRunner結果を受領';
const hash = value => typeof value === 'string' && /^[a-f0-9]{64}$/u.test(value);
const id = value => typeof value === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9_.:-]{1,99}$/u.test(value);
const time = value => Number.isSafeInteger(value) && value > 0;
const unavailable = () => fail('research-terminal-not-authorized',403);
const mismatch = () => fail('research-terminal-mismatch',409);
const baseKeys = ['projectId','taskId','runId','fence','actorId'];
const admissionKeys = [...baseKeys,'profile','workId','attemptId','inputSha256','expiresAtMs',
  'grantRevision','approvalRef','environment','scope'];
const terminalKeys = ['profile','workId','attemptId','taskId','runId','fence','startedAt',
  'completedAt','inputSha256','resultDigest'];
const record = (value, keys) => value && typeof value === 'object' &&
    Object.getPrototypeOf(value) === Object.prototype && Reflect.ownKeys(value).length === keys.length &&
    keys.every(key => {
      const d = Object.getOwnPropertyDescriptor(value,key);
      return d?.enumerable && Object.hasOwn(d,'value');
    }) ? Object.fromEntries(keys.map(key => [key,value[key]])) : null;

// Internal port only: the trusted host supplies independently verified
// admission and the authoritative queue reader. No caller result or public
// route; a successful adoption only requests normal human verification.
function createEvidencePort({dataPath,readAdmission,readResearchTerminal,clock=Date.now}, preview) {
  if (typeof readAdmission !== 'function' || typeof readResearchTerminal !== 'function') unavailable();
  return async taskId => {
    if (!id(taskId)) unavailable();
    const result = await transaction(dataPath, async data => {
      const task = data.tasks.find(row => row.id === taskId);
      const item = data.workflow?.items.find(row => row.taskId === taskId);
      const run = item?.runs.at(-1);
      if (!task || !run || !item.executionApproved || !item.approvalRef || run.reconciledAt ||
          run.actor.kind !== 'agent' || run.approvalRef !== item.approvalRef ||
          run.scope !== item.scope || run.environment !== item.environment ||
          !['claimed','running','waiting','verification','accepted'].includes(item.state)) unavailable();
      const projectId = localProjectId(task.project);
      const binding = Object.freeze({projectId,taskId,runId:run.id,fence:run.fence,actorId:run.actor.id});
      if (preview && (item.state !== 'verification' ||
          await preview.authorizePreview(binding) !== true)) unavailable();
      const leaseUntil = Date.parse(run.leaseUntil);
      const acquire = async () => {
        const admission = record(await readAdmission(binding),admissionKeys);
        const now = clock();
        if (!admission || !time(now) || !time(admission.expiresAtMs) || now >= leaseUntil ||
            now >= admission.expiresAtMs || admission.expiresAtMs > leaseUntil ||
            admission.profile !== profile || !id(admission.workId) || !id(admission.attemptId) ||
            !id(admission.grantRevision) || !hash(admission.inputSha256) ||
            baseKeys.some(key => admission[key] !== binding[key]) ||
            admission.approvalRef !== item.approvalRef || admission.environment !== item.environment ||
            admission.scope !== item.scope) unavailable();
        return {admission,now};
      };
      const prior = await acquire();
      const a = prior.admission;
      const terminal = record(await readResearchTerminal(a.workId),terminalKeys);
      const after = await acquire();
      if (digest(a) !== digest(after.admission)) unavailable();
      if (!terminal || ['profile','workId','attemptId','taskId','runId','fence','inputSha256']
          .some(key => terminal[key] !== a[key]) || !hash(terminal.resultDigest) ||
          !time(terminal.startedAt) || !time(terminal.completedAt) ||
          terminal.startedAt < Date.parse(run.startedAt) || terminal.completedAt < terminal.startedAt ||
          terminal.completedAt >= a.expiresAtMs || terminal.completedAt > after.now) mismatch();
      const receiptDigest = digest(['research-terminal-v1',a,terminal]);
      const commandId = 'runner-research-result-' + digest(['canonical-run-v1',binding]);
      const existing = data.workflow.commands.find(c => c.commandId === commandId && c.actorId === binding.actorId);
      const response = Object.freeze({taskId,kind:'research-evidence-v1',state:'pending-verification'});
      if (existing) {
        if (existing.researchEvidenceDigest !== receiptDigest || existing.operation !== 'result' ||
            existing.taskId !== taskId || existing.runId !== run.id || existing.fence !== run.fence ||
            run.result?.at !== existing.at || run.result?.outcome !== 'success' || run.result?.summary !== summary) mismatch();
        if (!preview) return {replay:true,receipt:response};
        const verified = record(await preview.readResearchAggregate(a.workId),['resultDigest','aggregate']);
        const unit = verified?.aggregate && Object.getOwnPropertyDescriptor(verified.aggregate,'unit')?.value;
        const bound = verified && bindResearchAggregate(verified.aggregate,unit,a.inputSha256);
        if (!bound || verified.resultDigest !== terminal.resultDigest ||
            bound.resultDigest !== terminal.resultDigest) mismatch();
        if (await preview.authorizePreview(binding) !== true) unavailable();
        if (digest((await acquire()).admission) !== digest(a)) unavailable();
        return {replay:true,receipt:Object.freeze({...response,runId:run.id,aggregate:bound.aggregate})};
      }
      if (preview || run.result || ['verification','accepted'].includes(item.state)) mismatch();
      const at = new Date(after.now);
      const reason = '研究サブタスクの検証済みRunner結果のみを記録';
      const actor = {id:binding.actorId,kind:'agent',taskIds:[taskId],allowedEnvironments:[item.environment]};
      const command = applyCommand(data,{operation:'result',commandId,taskId,revision:data.revision,
        runId:run.id,fence:run.fence,outcome:'success',summary,evidenceUrls:[],
        nextAction:'研究サブタスクの結果を確認する',reason},actor,at);
      if (command.replay) mismatch();
      command.receipt.researchEvidenceDigest = receiptDigest;
      return {receipt:response,at:at.toISOString(),reason,before:task,after:task,
        eventName:'hub.execution.changed',operation:'result',actorId:binding.actorId,taskId,
        executionBefore:command.before,executionAfter:command.after};
    });
    return result.receipt;
  };
}

export function createResearchEvidenceAdoption(options) {
  return createEvidencePort(options);
}

// Protected owner host only. The owner-specific check is independent of the
// Runner admission. Missing, revoked, uncommitted or invalid evidence must
// look absent; this view cannot adopt a result or touch operational history.
export function createResearchEvidencePreview({authorizePreview,readResearchAggregate,...options}) {
  if (typeof authorizePreview !== 'function' || typeof readResearchAggregate !== 'function') unavailable();
  const read = createEvidencePort(options,{authorizePreview,readResearchAggregate});
  return async taskId => {
    try { return await read(taskId); }
    catch { return null; }
  };
}
