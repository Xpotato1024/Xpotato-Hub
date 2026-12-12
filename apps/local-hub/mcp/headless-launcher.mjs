import { once } from 'node:events';
import { isAbsolute } from 'node:path';
import { openOrchestratorBriefStore } from '../orchestrator-intake.mjs';
import http from 'node:http';
import https from 'node:https';
import { constants } from 'node:crypto';
import { createFixedGitHostAuthority } from './fixed-git-host-authority.mjs';
import { openResidentBriefSource } from './resident-brief-source.mjs';
import { readAssignmentReadiness } from './assignment-readiness.mjs';
import { createAssignmentSnapshotReader } from './assignment-snapshot.mjs';
import { createMCPRequestHandler } from './server.mjs';
import { createRegisteredRunnerDispatch } from '../domain/registered-runner-dispatch.mjs';
import { GIT_PROFILE } from '../../local-runner/git-contract.mjs';
import { createFixedGitRunnerServer } from '../../local-runner/transport.mjs';
import { createRegisteredRunnerObservation } from '../domain/registered-runner-observation.mjs';

const briefName = 'hub_intake_orchestrator_brief';
const receiptName = 'hub_get_orchestrator_brief_receipt';
const assignmentReadinessName = 'hub_assignment_readiness';
const dispatchStatusName = 'hub_registered_dispatch_status';
const dispatchName = 'hub_dispatch_registered_git';
const token = value => typeof value === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,199}$/u.test(value);

// The embedding Hub host owns its configuration and authority adapters.
// None can be supplied by command-line arguments, environment, or MCP frames.
export function createHeadlessMcp({ dataPath, host, fixedTls, visibleProjectIds, clock = Date.now } = {}) {
  let loopbackTls = null;
  if (fixedTls !== undefined) {
    const { tls, queue, scope, readOwnerApproval } = fixedTls ?? {};
    const pem = value => (typeof value === 'string' && value.length > 0) || (Buffer.isBuffer(value) && value.length > 0);
    if (host !== undefined || !pem(tls?.key) || !pem(tls?.cert) || !pem(tls?.ca) ||
        typeof queue?.readGitEnrollment !== 'function') throw new Error('Invalid fixed Git TLS host');
    loopbackTls = { key:tls.key, cert:tls.cert, ca:tls.ca };
    host = { queue, ...createFixedGitHostAuthority({ scope, readOwnerApproval, clock,
      readGitEnrollment: (runner, repo) => queue.readGitEnrollment(runner, repo) }) };
  }
  const { projectId, action, authenticate, queue, readStandingTicket, readVerifiedRunner, intake, workerObservation,
    readAssignmentSnapshot, assignmentSources } = host ?? {};
  if (typeof dataPath !== 'string' || !isAbsolute(dataPath) || !token(projectId) || action !== GIT_PROFILE ||
      [authenticate, readStandingTicket, readVerifiedRunner, queue?.status].some(fn => typeof fn !== 'function')) {
    throw new Error('An authenticated, project-scoped Hub host is required');
  }
  if (intake !== undefined && (typeof intake?.path !== 'string' || !isAbsolute(intake.path) ||
      (typeof intake.resolveResidentPolicy !== 'function' && typeof intake.resolveStanding !== 'function') ||
      (intake.resolveResidentPolicy !== undefined && intake.resolveStanding !== undefined))) {
    throw new Error('An existing private intake store and standing lookup are required');
  }
  if (readAssignmentSnapshot !== undefined && typeof readAssignmentSnapshot !== 'function') {
    throw new TypeError('Assignment readiness requires a trusted source reader');
  }
  if (assignmentSources !== undefined && readAssignmentSnapshot !== undefined) {
    throw new TypeError('Configure exactly one assignment readiness source');
  }
  const readSnapshot = assignmentSources === undefined ? readAssignmentSnapshot : createAssignmentSnapshotReader({
    projectId, clock, readRoster:assignmentSources?.readRoster, readPlan:assignmentSources?.readPlan,
    readObservation:assignmentSources?.readObservation,
  });
  const assignmentReadiness = typeof readSnapshot === 'function' &&
    (visibleProjectIds === undefined || visibleProjectIds.includes(projectId)) ?
    principal => readAssignmentReadiness({dataPath, projectId, principal, readSnapshot, clock}) : null;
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
  const openResidentSource = () => openResidentBriefSource(intake.path, {
    authenticate, resolvePolicy: scope => scope === projectId ? intake.resolveResidentPolicy(scope) : null, clock,
  });
  const residentSourceConfigured = typeof intake?.resolveResidentPolicy === 'function';
  async function useResidentSource(method, ...args) {
    const source = openResidentSource();
    if (!source) throw Object.assign(new Error('orchestrator-intake-storage-unavailable'), { status: 503 });
    try { return await source[method](...args); } finally { source.close(); }
  }
  const resolveIntakeStanding = residentSourceConfigured ?
    selector => useResidentSource('resolveStanding', selector) : intake?.resolveStanding;
  const accessBrief = method => async (args, principal) => {
    const deny = () => Object.assign(new Error('orchestrator-intake-denied'), { status: 403 });
    if (args.projectId !== projectId) throw deny();
    const store = openOrchestratorBriefStore(intake.path, { resolveStanding: resolveIntakeStanding, now: clock },
      { requireResidentHandoff: true });
    if (!store) throw deny();
    try { return await store[method](principal, args); }
    finally { store.close(); }
  };
  const handleRequest = createMCPRequestHandler({
    dataPath, registeredDispatch: controller, assignmentReadiness,
    exposedTools: [dispatchName, dispatchStatusName, ...(intake ? [briefName, receiptName] : []),
      ...(assignmentReadiness ? [assignmentReadinessName] : [])],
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
  // Hub のリスナーで公開するには、常駐 AI の引き継ぎ元か、閲覧範囲内の割り当て情報源が必要。
  const handleHostedMcp = residentSourceConfigured || assignmentReadiness ? handleRequest : undefined;
  let fixtureServer;
  let runnerBuilt = false;
  const observations = workerObservation === undefined ? null :
    createRegisteredRunnerObservation(controller, workerObservation, clock);
  if (loopbackTls) {
    const server = https.createServer({ ...loopbackTls, requestCert:true, rejectUnauthorized:true,
      minVersion:'TLSv1.3', secureOptions:constants.SSL_OP_NO_TICKET, headersTimeout:10000,
      requestTimeout:15000, connectionsCheckingInterval:1000 }, handleRequest);
    return {
      controller,
      async listen(port = 0) {
        if (!Number.isSafeInteger(port) || !(port === 0 || (port >= 1024 && port <= 65535)))
          throw new Error('Invalid loopback TLS port');
        await once(server.listen(port, '127.0.0.1'), 'listening');
        return {port:server.address().port};
      },
      async close() { if (server.listening) await new Promise((resolve, reject) =>
        server.close(error => error ? reject(error) : resolve())); },
    };
  }
  return {
    handleRequest, handleHostedMcp, controller,
    ...(residentSourceConfigured ? { recordResidentBrief: (request, input) => useResidentSource('record', request, input) } : {}),
    ...(observations ? {
      readWorkerObservation: observations.readWorkerObservation,
      readEndpointObservationCounts: observations.readEndpointObservationCounts,
      createRunnerTransport(tls) {
        if (runnerBuilt) throw new Error('Runner transport already configured');
        const transport = createFixedGitRunnerServer(controller, tls, observations.withReceiver);
        runnerBuilt = true;
        return transport;
      },
    } : {}),
    get server() { return fixtureServer ??= http.createServer(handleRequest); },
  };
}
