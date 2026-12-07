export type WorkScope = Readonly<{
  workspaceId: string;
  projectId: string;
  repoId: string;
}>;

export type WorkClaimRequest = Readonly<{
  requestId: string;
  workId: string;
  scope: WorkScope;
  expectedRevision: number;
}>;

// Constructed by the runtime after authenticating the caller.
export type AuthenticatedRunner = Readonly<{ runnerId: string }>;
export type WorkClaimCommand = Readonly<{
  runnerId: string;
  request: WorkClaimRequest;
}>;

type ReceiptOf<Outcome> = Readonly<{
  requestId: string;
  expectedRevision: number;
} & Outcome>;

type RecordedReceipt = ReceiptOf<
  | { status: 'claimed'; revision: number }
  | { status: 'revision-conflict'; currentRevision: number }
  | { status: 'denied' | 'not-found' | 'already-claimed' | 'revision-exhausted' }
>;

export type WorkClaimReceipt = RecordedReceipt | ReceiptOf<{ status: 'request-id-conflict' }>;
export type WorkClaimResult = WorkClaimReceipt | Readonly<{
  status: 'invalid-request' | 'invalid-runner';
}>;

export interface WorkClaimStore {
  /**
   * Decide and commit in one atomic operation. Storage owns the clock, grant,
   * work revision and ownership, and globally unique request journal entry.
   * A failed CAS must re-evaluate against fresh storage state and time.
   * Return a receipt only after any required journal and work writes commit.
   */
  claimAtomically(command: WorkClaimCommand): Promise<WorkClaimReceipt>;
}

export function claimWork(
  store: WorkClaimStore,
  runner: AuthenticatedRunner,
  request: WorkClaimRequest,
): Promise<WorkClaimResult> {
  const runnerId = runner?.runnerId;
  if (!validId(runnerId)) return Promise.resolve({ status: 'invalid-runner' });
  if (!request?.scope) return Promise.resolve({ status: 'invalid-request' });

  const { requestId, workId, expectedRevision } = request;
  const { workspaceId, projectId, repoId } = request.scope;
  if (!validId(requestId) || !validId(workId) || !validId(workspaceId)
    || !validId(projectId) || !validId(repoId) || !validRevision(expectedRevision)) {
    return Promise.resolve({ status: 'invalid-request' });
  }

  return store.claimAtomically({
    runnerId,
    request: { requestId, workId, expectedRevision, scope: { workspaceId, projectId, repoId } },
  });
}

export type ClaimableWork = Readonly<{
  workId: string;
  scope: WorkScope;
  revision: number;
  claimedBy: string | null;
}>;

export type WorkClaimRecord = Readonly<{
  command: WorkClaimCommand;
  receipt: RecordedReceipt;
}>;

export type WorkClaimState = Readonly<{
  nowMs: number;
  grant: Readonly<{ runnerId: string; scope: WorkScope; expiresAtMs: number }> | null;
  work: ClaimableWork | null;
  prior: WorkClaimRecord | null;
}>;

export type WorkClaimDecision =
  | Readonly<{ kind: 'return'; receipt: WorkClaimReceipt }>
  | Readonly<{ kind: 'record'; record: WorkClaimRecord }>
  | Readonly<{ kind: 'claim'; record: WorkClaimRecord; work: ClaimableWork }>;

/** Shared rule for use within the store's atomic transaction or CAS. */
export function decideWorkClaim(command: WorkClaimCommand, state: WorkClaimState): WorkClaimDecision {
  const { runnerId, request } = command;
  const { requestId, workId, scope, expectedRevision } = request;
  const { nowMs, grant, work, prior } = state;
  const fields = { requestId, expectedRevision };

  if (prior) {
    const original = prior.command.request;
    if (prior.command.runnerId !== runnerId) return { kind: 'return', receipt: { ...fields, status: 'denied' } };
    if (original.requestId !== requestId || original.workId !== workId
      || original.expectedRevision !== expectedRevision || !sameScope(original.scope, scope)) {
      return { kind: 'return', receipt: { ...fields, status: 'request-id-conflict' } };
    }
    return { kind: 'return', receipt: prior.receipt };
  }

  const record = (receipt: RecordedReceipt): WorkClaimDecision => ({ kind: 'record', record: { command, receipt } });
  if (!validRevision(nowMs)) throw new Error('Invalid storage clock');
  if (!grant || grant.runnerId !== runnerId || !sameScope(grant.scope, scope)
    || !validRevision(grant.expiresAtMs) || grant.expiresAtMs <= nowMs) {
    return record({ ...fields, status: 'denied' });
  }
  if (!work || work.workId !== workId || !sameScope(work.scope, scope)) {
    return record({ ...fields, status: 'not-found' });
  }
  if (!validRevision(work.revision) || (work.claimedBy !== null && !validId(work.claimedBy))) {
    throw new Error('Invalid stored work state');
  }
  if (work.revision !== expectedRevision) {
    return record({ ...fields, status: 'revision-conflict', currentRevision: work.revision });
  }
  if (work.claimedBy !== null) return record({ ...fields, status: 'already-claimed' });
  if (work.revision === Number.MAX_SAFE_INTEGER) return record({ ...fields, status: 'revision-exhausted' });

  const revision = work.revision + 1;
  return {
    kind: 'claim',
    record: { command, receipt: { ...fields, status: 'claimed', revision } },
    work: { ...work, revision, claimedBy: runnerId },
  };
}

function sameScope(left: WorkScope, right: WorkScope): boolean {
  return left.workspaceId === right.workspaceId
    && left.projectId === right.projectId
    && left.repoId === right.repoId;
}

function validId(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 128
    && !/[^A-Za-z0-9_.:-]/.test(value);
}

function validRevision(value: number): boolean {
  return Number.isSafeInteger(value) && value >= 0;
}
