import { randomUUID } from 'node:crypto';
import {
  assertIsoTimestamp,
  cloneFrozen,
  cloneSnapshot,
  type ActionPermit,
  type EntitySnapshot,
  type KernelEvent,
  type Principal,
  type Proposal,
  type RunRecord,
} from './ir.js';
import { AdapterRegistry, type CapabilityProvider, type PolicyEvaluator } from './manifest.js';
import { buildLedgerPolicy, normalizeCounters, type LedgerPolicy } from './ledger.js';
import { MemorySnapshotStore, type KernelSnapshot, type SnapshotStore } from './store.js';
import { createEmptySnapshot, freezeReadView, recoverExecutingProposals, validateSnapshot } from './snapshot.js';
import { defaultPolicyEvaluator } from './policy.js';
import { eventFingerprint } from './fingerprint.js';
import { detachEvent } from './events.js';
import { handleActionRequest } from './action-handler.js';
import { handleProposalDecision } from './decision-handler.js';
import { containExecutingError } from './execution.js';
import { handleObservation } from './observation-handler.js';
import { handleDelegationGrant, handleDelegationRevoke, delegationRunScope } from './delegation.js';
import {
  canAccessScope,
  result,
  StorageWriteError,
  validatePrincipal,
  type IngestResult,
  type KernelRuntime,
  type PartialRecord,
} from './runtime.js';
import { buildRunRecord, runVisibleTo, trimRetention } from './run-log.js';
import type { ArchivedRunBatch, RunArchive } from './chain.js';

export type { IngestResult } from './runtime.js';

export interface SluiceOptions {
  readonly store?: SnapshotStore;
  readonly providers?: readonly CapabilityProvider[];
  readonly clock?: () => string;
  readonly policy?: Partial<LedgerPolicy>;
  readonly policyEvaluator?: PolicyEvaluator;
  /** Optional secret enabling HMAC-authenticated proposal digests in the persisted snapshot. */
  readonly integrityKey?: string;
  /** Optional sink receiving hash-linked batches of runs that leave the active retention window. */
  readonly archive?: RunArchive;
}

interface PendingArchive {
  readonly batch: ArchivedRunBatch;
  readonly revision: number;
}

export class Sluice {
  private readonly store: SnapshotStore;
  private readonly archive: RunArchive | null;
  private readonly registry = new AdapterRegistry();
  private readonly runtimeBase: Omit<KernelRuntime, 'now' | 'persistIntent' | 'newId'> & { persistIntent: KernelRuntime['persistIntent']; };
  private readonly clock: () => string;
  private snap: KernelSnapshot;
  private writeChain: Promise<void> = Promise.resolve();
  private pendingArchives: PendingArchive[] = [];

  private constructor(
    store: SnapshotStore,
    snap: KernelSnapshot,
    policy: LedgerPolicy,
    policyEvaluator: PolicyEvaluator,
    clock: () => string,
    integrityKey: string | undefined,
    archive: RunArchive | undefined,
  ) {
    this.store = store;
    this.archive = archive ?? null;
    this.snap = snap;
    this.clock = clock;
    this.runtimeBase = {
      registry: this.registry,
      policy,
      policyEvaluator,
      ...(integrityKey !== undefined ? { integrityKey } : {}),
      persistIntent: (draft: KernelSnapshot) => this.saveIntermediate(draft),
    };
  }

  static async create(options: SluiceOptions = {}): Promise<Sluice> {
    const clock = options.clock ?? (() => new Date().toISOString());
    const now = assertIsoTimestamp(clock(), 'clock');
    if (options.integrityKey !== undefined && (typeof options.integrityKey !== 'string' || options.integrityKey.length < 16)) {
      throw new RangeError('integrityKey must be a string of at least 16 characters');
    }
    const store = options.store ?? new MemorySnapshotStore();
    const loaded = await store.load();
    const snap = loaded ? recoverExecutingProposals(validateSnapshot(loaded)) : createEmptySnapshot(now);
    const policy = buildLedgerPolicy(options.policy);
    const evaluator = options.policyEvaluator ?? defaultPolicyEvaluator;
    if (typeof evaluator !== 'function') {
      throw new TypeError('policyEvaluator must be a synchronous function');
    }
    const kernel = new Sluice(store, snap, policy, evaluator, clock, options.integrityKey, options.archive);
    for (const provider of options.providers ?? []) {
      kernel.registerAdapter(provider);
    }
    return kernel;
  }

  registerAdapter(provider: CapabilityProvider): void {
    this.registry.register(provider);
  }

  listManifests() {
    return this.registry.listManifests();
  }

  getSnapshot(principal: Principal): readonly EntitySnapshot[] {
    const p = validatePrincipal(principal);
    return freezeReadView(this.snap.entities ? visibleEntities(this.snap, p) : []);
  }

  getPendingProposals(principal: Principal): readonly Proposal[] {
    const p = validatePrincipal(principal);
    const visible = this.snap.proposals.filter((prop) => {
      if (prop.status !== 'pending' || !canAccessScope(p, prop.scope)) return false;
      if (prop.principalId === p.id) return true;
      if (p.role !== 'owner') return false;
      const entityOwner = prop.beforeSnapshot?.ownerId ?? null;
      // A creation request has no entity owner yet: same-owner creation is confirmed by its requester.
      return entityOwner !== null ? entityOwner === p.id : prop.requesterRole !== 'owner';
    });
    return freezeReadView(visible);
  }

  getRunRecords(principal: Principal): readonly RunRecord[] {
    const p = validatePrincipal(principal);
    const visible = this.snap.runs.filter((r) => runVisibleTo(p, this.snap.delegations, r.scope, r.principalId, r.occurredAt));
    return freezeReadView(visible);
  }

  getPermits(principal: Principal): readonly ActionPermit[] {
    const p = validatePrincipal(principal);
    const visible = this.snap.permits.filter((permit) => runVisibleTo(p, this.snap.delegations, permit.scope, permit.principalId, permit.issuedAt));
    return freezeReadView(visible);
  }

  ingest(event: KernelEvent): Promise<RunRecord> {
    return this.ingestWithOutput(event).then(({ record }) => record);
  }

  ingestWithOutput(event: KernelEvent): Promise<IngestResult> {
    let detached: KernelEvent;
    try {
      detached = detachEvent(event);
    } catch (err) {
      return Promise.reject(err);
    }
    const run = this.writeChain.then(() => this.processSerialized(detached));
    this.writeChain = run.then(() => undefined, () => undefined);
    return run;
  }

  private enqueueArchive(draft: KernelSnapshot, batch: ArchivedRunBatch | null): void {
    if (batch && this.archive) this.pendingArchives.push({ batch, revision: draft.revision });
  }

  private async flushArchive(revision: number): Promise<void> {
    if (!this.archive) return;
    while (this.pendingArchives.length > 0 && this.pendingArchives[0]!.revision <= revision) {
      const next = this.pendingArchives[0]!;
      try {
        await this.archive.append(next.batch);
      } catch {
        // Keep the batch pending; the next committed write retries the queue in order.
        return;
      }
      this.pendingArchives.shift();
    }
  }

  private async saveIntermediate(draft: KernelSnapshot): Promise<void> {
    try {
      const candidate = cloneSnapshot(draft);
      candidate.revision = this.snap.revision + 1;
      await this.store.save(candidate);
      this.snap = cloneSnapshot(candidate);
      await this.flushArchive(candidate.revision);
    } catch (err) {
      throw new StorageWriteError(`Write-ahead persistence failed: ${err instanceof Error ? err.message : String(err)}`, {
        cause: err,
      });
    }
  }

  private async processSerialized(event: KernelEvent): Promise<IngestResult> {
    const now = assertIsoTimestamp(this.clock(), 'clock');
    const principalId = event.principal.id;
    let fingerprint: string;
    try {
      fingerprint = eventFingerprint(event);
    } catch (err) {
      return this.asResult(this.makeRecord(this.snap, event, this.extractEventScope(event), 'BLOCKED', 'INVALID_EVENT', String(err)), null);
    }
    const existingIdem = this.snap.idempotencyRecords.find((r) => r.principalId === principalId && r.key === event.idempotencyKey);
    if (existingIdem) {
      const same = existingIdem.fingerprint === fingerprint;
      return this.asResult(
        this.makeRecord(
          this.snap,
          event,
          this.extractEventScope(event),
          same ? 'SILENT' : 'BLOCKED',
          same ? 'DUPLICATE_IDEMPOTENCY_KEY' : 'IDEMPOTENCY_KEY_CONFLICT',
          same ? 'Duplicate event ignored' : 'Idempotency key already bound to a different payload',
        ),
        null,
      );
    }

    if (Date.parse(event.occurredAt) > Date.parse(now) + 5 * 60_000) {
      const partial = result('global', 'BLOCKED', 'INVALID_EVENT_TIME', 'Event timestamp is too far ahead of kernel clock');
      return this.persistSimple(event, now, fingerprint, partial);
    }

    const draft = cloneSnapshot(this.snap);
    draft.ledger = normalizeCounters(draft.ledger, now);
    draft.idempotencyRecords.push({ principalId, key: event.idempotencyKey, fingerprint });
    const runtime: KernelRuntime = {
      ...this.runtimeBase,
      now,
      newId: (prefix: string) => `${prefix}_${randomUUID()}`,
    };

    let partial: PartialRecord;
    try {
      partial = await this.dispatch(runtime, draft, event);
    } catch (err) {
      partial = containExecutingError(draft, runtime.now, err);
    }

    if (partial.discardDraft) {
      const clean = cloneSnapshot(this.snap);
      const record = this.makeRecord(clean, event, partial.scope, partial.terminal, partial.code, partial.summary, partial);
      return this.asResult(record, partial.output ?? null);
    }

    draft.seq += 1;
    const record = this.makeRecord(draft, event, partial.scope, partial.terminal, partial.code, partial.summary, partial);
    draft.runs.push(cloneFrozen(record));
    draft.revision = this.snap.revision + 1;
    const batch = trimRetention(
      draft.runs,
      draft.idempotencyRecords,
      this.runtimeBase.policy.maxRetainedRuns,
      this.runtimeBase.policy.maxRetainedIdempotencyKeys,
      record.occurredAt,
    );
    this.enqueueArchive(draft, batch);
    try {
      await this.store.save(draft);
    } catch (err) {
      this.pendingArchives = this.pendingArchives.filter((entry) => entry.revision !== draft.revision);
      throw new StorageWriteError(`Final snapshot persistence failed: ${err instanceof Error ? err.message : String(err)}`, {
        cause: err,
      });
    }
    this.snap = cloneSnapshot(draft);
    await this.flushArchive(draft.revision);
    return this.asResult(record, partial.output ?? null);
  }

  private asResult(record: RunRecord, output: Readonly<Record<string, unknown>> | null): IngestResult {
    return { record: cloneFrozen(record), output: output ? cloneFrozen(output) : null };
  }

  private async dispatch(runtime: KernelRuntime, draft: KernelSnapshot, event: KernelEvent): Promise<PartialRecord> {
    if (event.kind === 'action.request') return handleActionRequest(runtime, draft, event);
    if (event.kind === 'proposal.decision') return handleProposalDecision(runtime, draft, event);
    if (event.kind === 'observation') return handleObservation(runtime, draft, event);
    if (event.kind === 'delegation.grant') return handleDelegationGrant(runtime, draft, event);
    if (event.kind === 'delegation.revoke') return handleDelegationRevoke(runtime, draft, event);
    return result('global', 'BLOCKED', 'UNKNOWN_EVENT_KIND', `Unsupported event kind: ${String((event as unknown as { kind?: unknown }).kind)}`);
  }

  private async persistSimple(event: KernelEvent, now: string, fingerprint: string, partial: PartialRecord): Promise<IngestResult> {
    const draft = cloneSnapshot(this.snap);
    draft.ledger = normalizeCounters(draft.ledger, now);
    draft.seq += 1;
    const record = this.makeRecord(draft, event, partial.scope, partial.terminal, partial.code, partial.summary, partial);
    draft.runs.push(cloneFrozen(record));
    draft.idempotencyRecords.push({ principalId: event.principal.id, key: event.idempotencyKey, fingerprint });
    draft.revision = this.snap.revision + 1;
    const batch = trimRetention(
      draft.runs,
      draft.idempotencyRecords,
      this.runtimeBase.policy.maxRetainedRuns,
      this.runtimeBase.policy.maxRetainedIdempotencyKeys,
      record.occurredAt,
    );
    this.enqueueArchive(draft, batch);
    try {
      await this.store.save(draft);
    } catch (err) {
      this.pendingArchives = this.pendingArchives.filter((entry) => entry.revision !== draft.revision);
      throw new StorageWriteError(`Final snapshot persistence failed: ${err instanceof Error ? err.message : String(err)}`, {
        cause: err,
      });
    }
    this.snap = cloneSnapshot(draft);
    await this.flushArchive(draft.revision);
    return this.asResult(record, null);
  }

  private extractEventScope(event: KernelEvent): string {
    if (event.kind === 'action.request') {
      return this.registry.getManifest(event.adapterId, event.actionName)?.defaultScope ?? 'global';
    }
    if (event.kind === 'proposal.decision') {
      return this.snap.proposals.find((p) => p.id === event.proposalId)?.scope ?? 'global';
    }
    if (event.kind === 'delegation.grant') return delegationRunScope(event.scopes);
    if (event.kind === 'delegation.revoke') {
      return delegationRunScope(this.snap.delegations.find((d) => d.delegationId === event.delegationId)?.scopes);
    }
    if (event.kind === 'observation') return event.scope;
    return 'global';
  }

  private makeRecord(
    snap: KernelSnapshot,
    event: KernelEvent,
    scope: string,
    terminal: RunRecord['terminal'],
    code: string,
    summary: string,
    extra: Pick<PartialRecord, 'proposalId' | 'permitId' | 'delegationId' | 'entityRef' | 'beforeVersion' | 'afterVersion' | 'verification' | 'evidenceIds'> = {},
  ): RunRecord {
    return buildRunRecord(snap.seq, snap.runs, `run_${randomUUID()}`, event, scope, terminal, code, summary, extra);
  }
}

function visibleEntities(snap: KernelSnapshot, principal: Principal): EntitySnapshot[] {
  return Object.values(snap.entities).filter((e) => canAccessScope(principal, e.scope) && e.ownerId === principal.id);
}
