import { cloneFrozen, type Delegation, type IdempotencyRecord, type KernelEvent, type Principal, type RunRecord } from './ir.js';
import { canAccessScope, delegationCoversScope } from './runtime.js';
import { isDelegationActive } from './delegation.js';
import { hashRunChain, lastRunHash, type ArchivedRunBatch, type RunChainBody } from './chain.js';

export type RunExtra = Partial<
  Pick<RunRecord, 'proposalId' | 'permitId' | 'delegationId' | 'entityRef' | 'beforeVersion' | 'afterVersion' | 'verification' | 'evidenceIds'>
>;

/** Builds the next run record, linking it to the previous record hash in the audit chain. */
export function buildRunRecord(
  seq: number,
  runs: readonly RunRecord[],
  runId: string,
  event: KernelEvent,
  scope: string,
  terminal: RunRecord['terminal'],
  code: string,
  summary: string,
  extra: RunExtra = {},
): RunRecord {
  const body: RunChainBody = {
    seq,
    runId,
    eventId: event.eventId,
    idempotencyKey: event.idempotencyKey,
    occurredAt: event.occurredAt,
    source: event.source,
    principalId: event.principal.id,
    scope,
    terminal,
    code,
    summary,
    proposalId: extra.proposalId ?? null,
    permitId: extra.permitId ?? null,
    delegationId: extra.delegationId ?? null,
    entityRef: extra.entityRef ?? null,
    beforeVersion: extra.beforeVersion ?? null,
    afterVersion: extra.afterVersion ?? null,
    verification: extra.verification ?? null,
    evidenceIds: extra.evidenceIds ?? [],
    prevHash: lastRunHash(runs),
  };
  return { ...body, recordHash: hashRunChain(body) };
}

/**
 * Enforces the active retention window after a run append. Runs that age out are
 * returned as a hash-linked batch for the archive seam; idempotency records keep
 * their own bounded window so replay protection and the run log are sized
 * independently.
 */
export function trimRetention(
  runs: RunRecord[],
  idempotencyRecords: IdempotencyRecord[],
  runsCap: number,
  idempotencyCap: number,
  trimmedAt: string,
): ArchivedRunBatch | null {
  const overflow = runs.length - runsCap;
  let batch: ArchivedRunBatch | null = null;
  if (overflow > 0) {
    const trimmed = runs.splice(0, overflow);
    batch = cloneFrozen({ trimmedAt, runs: trimmed, headHash: lastRunHash(trimmed) });
  }
  if (idempotencyRecords.length > idempotencyCap) {
    idempotencyRecords.splice(0, idempotencyRecords.length - idempotencyCap);
  }
  return batch;
}

/** Owners see runs executed on their behalf by a principal holding an active delegation over the run scope. */
export function runVisibleTo(
  principal: Principal,
  delegations: readonly Delegation[],
  scope: string,
  actorId: string,
  at: string,
): boolean {
  if (!canAccessScope(principal, scope)) return false;
  if (actorId === principal.id) return true;
  if (principal.role !== 'owner') return false;
  return delegations.some(
    (delegation) =>
      delegation.fromOwnerId === principal.id &&
      delegation.toPrincipalId === actorId &&
      isDelegationActive(delegation, at) &&
      delegationCoversScope(delegation.scopes, scope),
  );
}
