import { createHash } from 'node:crypto';
import { openPrivateIntakeExtension } from '../intake-store.mjs';

const id = value => typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(value);
const reject = (status, reason) => Object.assign(new Error(reason), { status });

// Called by an already configured host transport, never by an MCP tool.
// authenticate is the host's existing principal verifier. The host standing
// policy designates one resident and one orchestrator; callers select neither.
export function openResidentBriefSource(path, { authenticate, resolvePolicy, clock = Date.now }, options) {
  if (![authenticate, resolvePolicy, clock].every(fn => typeof fn === 'function'))
    throw new TypeError('host resident brief authority required');
  return openPrivateIntakeExtension(path, db => {
    if (options?.create) db.exec(`
      CREATE TABLE IF NOT EXISTS intake_resident_brief(
        projectId TEXT NOT NULL, commandId TEXT NOT NULL, residentId TEXT NOT NULL,
        orchestratorId TEXT NOT NULL, grantRef TEXT NOT NULL, sourceRef TEXT NOT NULL,
        title TEXT NOT NULL, objective TEXT NOT NULL,
        PRIMARY KEY(projectId, commandId)
      ) STRICT;`);
    const read = db.prepare('SELECT * FROM intake_resident_brief WHERE projectId = ? AND commandId = ?');
    const insert = db.prepare(`INSERT INTO intake_resident_brief VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(projectId, commandId) DO NOTHING`);
    const policy = async projectId => {
      const value = await resolvePolicy(projectId), now = clock();
      if (!value || value.projectId !== projectId || ![value.residentId, value.orchestratorId, value.grantRef].every(id) ||
          ![now, value.notBeforeMs, value.expiresAtMs].every(Number.isSafeInteger) ||
          now < value.notBeforeMs || now >= value.expiresAtMs) return null;
      return value;
    };
    const validText = (value, limit) => typeof value === 'string' && value.isWellFormed() &&
      !/[\u0000-\u001F\u007F-\u009F\u202A-\u202E\u2066-\u2069]/u.test(value) &&
      value.trim() && Buffer.byteLength(value, 'utf8') <= limit;
    return {
      async record(request, input) {
        const principal = await authenticate(request);
        if (principal?.kind !== 'dot' || !id(principal.id)) throw reject(403, 'resident-handoff-denied');
        if (!input || Object.getPrototypeOf(input) !== Object.prototype || Object.keys(input).length !== 4 ||
            !['projectId', 'commandId', 'title', 'objective'].every(key => Object.hasOwn(input, key)) ||
            !id(input.projectId) || !id(input.commandId) ||
            !validText(input.title, 240) || !validText(input.objective, 1200)) throw reject(400, 'resident-handoff-invalid');
        const { projectId, commandId, title, objective } = input;
        const nowPolicy = await policy(projectId);
        if (!nowPolicy || principal.projectId !== projectId || principal.id !== nowPolicy.residentId)
          throw reject(403, 'resident-handoff-denied');
        const { residentId, orchestratorId, grantRef } = nowPolicy;
        const sourceRef = createHash('sha256').update(JSON.stringify(
          ['resident-brief-v1', projectId, commandId, residentId, orchestratorId, grantRef, title, objective])).digest('hex');
        insert.run(projectId, commandId, residentId, orchestratorId, grantRef, sourceRef, title, objective);
        if (read.get(projectId, commandId)?.sourceRef !== sourceRef) throw reject(409, 'resident-handoff-conflict');
        return { projectId, commandId, sourceRef };
      },
      async resolveStanding({ actorId, projectId, commandId }) {
        const nowPolicy = await policy(projectId), row = read.get(projectId, commandId);
        if (!nowPolicy || !row || actorId !== nowPolicy.orchestratorId || row.orchestratorId !== actorId ||
            row.residentId !== nowPolicy.residentId || row.grantRef !== nowPolicy.grantRef) return null;
        const { residentId, orchestratorId, sourceRef, grantRef, title, objective } = row;
        const { notBeforeMs, expiresAtMs } = nowPolicy;
        return { actorId, projectId, action: 'brief-intake', grantRef, sourceRef, notBeforeMs, expiresAtMs,
          residentHandoff: { residentId, orchestratorId, sourceRef, projectId, commandId, title, objective } };
      },
    };
  }, options);
}
