import { isAbsolute } from 'node:path';
import { openOrchestratorBriefStore } from '../orchestrator-intake.mjs';
import { createMCPServer } from './server.mjs';
import { createRegisteredRunnerDispatch } from '../domain/registered-runner-dispatch.mjs';
import { GIT_PROFILE } from '../../local-runner/git-contract.mjs';

const briefName = 'hub_intake_orchestrator_brief';
const receiptName = 'hub_get_orchestrator_brief_receipt';
const dispatchName = 'hub_dispatch_registered_git';
const token = value => typeof value === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,199}$/u.test(value);

// The embedding Hub host owns its configuration and authority adapters.
// None can be supplied by command-line arguments, environment, or MCP frames.
export function createHeadlessMcp({ dataPath, host, clock = Date.now } = {}) {
  const { projectId, action, authenticate, queue, readStandingTicket, readVerifiedRunner, intake } = host ?? {};
  if (typeof dataPath !== 'string' || !isAbsolute(dataPath) || !token(projectId) || action !== GIT_PROFILE ||
      [authenticate, readStandingTicket, readVerifiedRunner, queue?.status].some(fn => typeof fn !== 'function')) {
    throw new Error('An authenticated, project-scoped Hub host is required');
  }
  if (intake !== undefined && (typeof intake?.path !== 'string' ||
      !isAbsolute(intake.path) || typeof intake.resolveStanding !== 'function')) {
    throw new Error('An existing private intake store and standing lookup are required');
  }
  const controller = createRegisteredRunnerDispatch({
    dataPath, queue, clock,
    async readStandingTicket(selector) {
      if (selector.projectId !== projectId) return null;
      const approved = await readStandingTicket(selector);
      const binding = approved?.ticket?.binding;
      if (!binding || binding.projectId !== projectId || binding.profile !== action) return null;
      const identity = await readVerifiedRunner(binding.runnerId);
      const now = clock();
      if (!identity || identity.fingerprint !== binding.fingerprint ||
          !Number.isSafeInteger(identity.validFrom) || !Number.isSafeInteger(identity.validTo) ||
          !(identity.validFrom <= now && now < identity.validTo)) return null;
      try {
        const enrollment = queue.status(identity);
        return enrollment.state === 'active' && enrollment.runner === binding.runnerId &&
          enrollment.fingerprint === binding.fingerprint ? approved : null;
      } catch { return null; }
    },
  });
  const accessBrief = method => async (args, principal) => {
    const deny = () => Object.assign(new Error('orchestrator-intake-denied'), { status: 403 });
    if (args.projectId !== projectId) throw deny();
    const store = openOrchestratorBriefStore(intake.path, { resolveStanding: intake.resolveStanding, now: clock },
      { requireResidentHandoff: true });
    if (!store) throw deny();
    try { return await store[method](principal, args); }
    finally { store.close(); }
  };
  const server = createMCPServer({
    dataPath, registeredDispatch: controller, exposedTools: [dispatchName, ...(intake ? [briefName, receiptName] : [])],
    pendingBrief: intake ? accessBrief('acceptBrief') : null,
    briefReceipt: intake ? accessBrief('readBriefReceipt') : null,
    async authenticate(req) {
      const principal = await authenticate(req);
      if (principal?.projectId !== projectId || principal.kind !== 'agent' ||
          principal.role !== 'orchestrator' || !token(principal.id) || !Array.isArray(principal.taskIds) ||
          principal.taskIds.length === 0 || principal.taskIds.some(id => !token(id))) return null;
      return Object.freeze({ ...principal, taskIds: Object.freeze([...principal.taskIds]) });
    },
  });
  return { server, controller };
}
