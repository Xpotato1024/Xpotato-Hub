import { once } from 'node:events';
import { createFixedGitHostAuthority } from './fixed-git-host-authority.mjs';
import { isAbsolute } from 'node:path';
import { openOrchestratorBriefStore } from '../orchestrator-intake.mjs';
import { createMCPServer } from './server.mjs';
import { createRegisteredRunnerDispatch } from '../domain/registered-runner-dispatch.mjs';
import { GIT_PROFILE } from '../../local-runner/git-contract.mjs';

const briefName = 'hub_intake_orchestrator_brief';
const dispatchName = 'hub_dispatch_registered_git';
const token = value => typeof value === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,199}$/u.test(value);

// The embedding Hub host owns its configuration and authority adapters.
// None can be supplied by command-line arguments, environment, or MCP frames.
export function createHeadlessMcp({ dataPath, host, fixedTls, clock = Date.now } = {}) {
  // HTTPS mode accepts only local host-owned inputs. It cannot reuse the
  // HTTP fixture auth hook or enable arbitrary MCP tools/intake actions.
  let loopbackTls = null;
  if (fixedTls !== undefined) {
    const { tls, queue, scope, readOwnerApproval } = fixedTls ?? {};
    const pem = value => (typeof value === 'string' && value.length > 0) || (Buffer.isBuffer(value) && value.length > 0);
    if (host !== undefined || !pem(tls?.key) || !pem(tls?.cert) || !pem(tls?.ca) ||
        typeof queue?.readGitEnrollment !== 'function') throw new Error('Invalid fixed Git TLS host');
    loopbackTls = { key: tls.key, cert: tls.cert, ca: tls.ca };
    host = { queue, ...createFixedGitHostAuthority({ scope, readOwnerApproval, clock,
      readGitEnrollment: (runner, repo) => queue.readGitEnrollment(runner, repo) }) };
  }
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
  const server = createMCPServer({
    dataPath, loopbackTls, registeredDispatch: controller, exposedTools: [dispatchName, ...(intake ? [briefName] : [])],
    pendingBrief: intake ? async (args, principal) => {
      const deny = () => Object.assign(new Error('orchestrator-intake-denied'), { status: 403 });
      if (args.projectId !== projectId) throw deny();
      const store = openOrchestratorBriefStore(intake.path, { resolveStanding: intake.resolveStanding, now: clock });
      if (!store) throw deny();
      try { return await store.acceptBrief(principal, args); }
      finally { store.close(); }
    } : null,
    async authenticate(req) {
      const principal = await authenticate(req);
      if (principal?.projectId !== projectId || principal.kind !== 'agent' ||
          principal.role !== 'orchestrator' || !token(principal.id) || !Array.isArray(principal.taskIds) ||
          principal.taskIds.length === 0 || principal.taskIds.some(id => !token(id))) return null;
      return Object.freeze({ ...principal, taskIds: Object.freeze([...principal.taskIds]) });
    },
  });
  if (loopbackTls === null) return { server, controller };
  // Do not expose a generic bind(address) capability through this adapter.
  return {
    controller,
    async listen(port = 0) {
      if (!Number.isSafeInteger(port) || !(port === 0 || (port >= 1024 && port <= 65535))) {
        throw new Error('Invalid loopback TLS port');
      }
      await once(server.listen(port, '127.0.0.1'), 'listening');
      return { port: server.address().port };
    },
    async close() {
      if (server.listening) await new Promise((resolve, reject) =>
        server.close(error => error ? reject(error) : resolve()));
    },
  };
}
