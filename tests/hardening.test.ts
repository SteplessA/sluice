import { describe, expect, it } from 'vitest';
import {
  MAX_SNAPSHOT_RUNS,
  MemorySnapshotStore,
  SingleFileJsonStore,
  StorageConflictError,
  StorageCorruptionError,
  StorageWriteError,
  Sluice,
  createEmptySnapshot,
  validateSnapshot,
  type ActionManifest,
  type ActionRequestEvent,
  type CapabilityProvider,
  type KernelSnapshot,
  type ObservationEvent,
  type PolicyDecision,
  type Principal,
  type ProposalDecisionEvent,
  type SnapshotStore,
} from '../src/index.js';
import { LocalTodoAdapter } from '../src/adapters/todo_adapter.js';

const ALICE: Principal = { id: 'alice', role: 'owner', scopes: ['local:todo'] };
const BOB: Principal = { id: 'bob', role: 'owner', scopes: ['local:todo'] };
const T0 = '2026-01-10T09:00:00.000Z';
const T1 = '2026-01-10T09:05:00.000Z';

function todoAdapter(
  items: Array<{ id: string; ownerId?: string; title: string; done?: boolean; locked?: boolean }> = [
    { id: 'todo-1', ownerId: ALICE.id, title: 'Initial task' },
    { id: 'todo-2', ownerId: BOB.id, title: 'Bob task' },
  ],
): LocalTodoAdapter {
  return new LocalTodoAdapter(
    items.map((i) => ({
      id: i.id,
      ownerId: i.ownerId ?? ALICE.id,
      title: i.title,
      done: i.done ?? false,
      locked: i.locked ?? false,
      completedAt: i.done ? '2026-01-10T08:00:00.000Z' : null,
    })),
  );
}

let counter = 0;
function nextEventId(): string {
  counter += 1;
  return `evt_h${counter}`;
}

function requestEvent(
  overrides: Partial<ActionRequestEvent> & Pick<ActionRequestEvent, 'adapterId' | 'actionName' | 'args'>,
): ActionRequestEvent {
  return {
    kind: 'action.request',
    eventId: nextEventId(),
    idempotencyKey: `idem_h${counter}`,
    occurredAt: T0,
    source: 'test',
    principal: ALICE,
    ...overrides,
  };
}

function decisionEvent(proposalId: string, overrides: Partial<ProposalDecisionEvent> = {}): ProposalDecisionEvent {
  return {
    kind: 'proposal.decision',
    eventId: nextEventId(),
    idempotencyKey: `idem_h${counter}`,
    occurredAt: T1,
    source: 'test',
    principal: ALICE,
    proposalId,
    decision: 'approve',
    ...overrides,
  };
}

function observationEvent(overrides: Partial<ObservationEvent> = {}): ObservationEvent {
  return {
    kind: 'observation',
    eventId: nextEventId(),
    idempotencyKey: `idem_h${counter}`,
    occurredAt: T0,
    source: 'test-observer',
    principal: ALICE,
    ref: { adapterId: 'local-todo', entityType: 'todo', entityId: 'todo-1' },
    observedVersion: 1,
    ownerId: ALICE.id,
    scope: 'local:todo',
    data: { id: 'todo-1', title: 'Initial task', done: false },
    evidenceId: 'evid-1',
    ...overrides,
  };
}

function clock(start: string): { clock: () => string; set: (next: string) => void } {
  let now = start;
  return { clock: () => now, set: (next: string) => (now = next) };
}

/** In-memory store wrapper that simulates storage outages by rejecting selected save calls. */
class ScriptedStore implements SnapshotStore {
  readonly inner: MemorySnapshotStore;
  saves = 0;
  failAt = new Set<number>();

  constructor(inner = new MemorySnapshotStore()) {
    this.inner = inner;
  }

  load(): Promise<KernelSnapshot | null> {
    return this.inner.load();
  }

  async save(snapshot: KernelSnapshot): Promise<void> {
    this.saves += 1;
    if (this.failAt.has(this.saves)) throw new Error('simulated storage outage');
    await this.inner.save(snapshot);
  }
}

/** Wraps the local todo example with a modified todo.complete contract or a removable entity. */
function variant(
  todo: LocalTodoAdapter,
  patch: Partial<ActionManifest>,
  isPresent?: () => boolean,
): CapabilityProvider {
  return {
    adapterId: todo.adapterId,
    listManifests: () => todo.listManifests().map((m) => (m.actionName === 'todo.complete' ? { ...m, ...patch } : m)),
    readEntity: (ref, principal) => (isPresent && !isPresent() ? null : todo.readEntity(ref, principal)),
    execute: (name, args, ctx) => todo.execute(name, args, ctx),
  };
}

describe('Sluice hardening contracts', () => {
  it('1. write-ahead persistence failure on a direct action leaves external software untouched and discards the draft', async () => {
    const todo = todoAdapter();
    const store = new ScriptedStore();
    const kernel = await Sluice.create({ store, providers: [todo], clock: () => T0, policy: { maxActionsPerDay: 1 } });
    store.failAt.add(store.saves + 1);

    const failed = await kernel.ingest(requestEvent({ adapterId: 'local-todo', actionName: 'todo.rename', args: { id: 'todo-1', title: 'Lost write' } }));
    expect(failed.terminal).toBe('HANDOVER');
    expect(failed.code).toBe('INTENT_PERSISTENCE_FAILED');
    expect(todo.executeCount).toBe(0);
    expect(todo.get('todo-1')?.title).toBe('Initial task');
    expect(kernel.getPermits(ALICE)).toHaveLength(0);
    expect(kernel.getRunRecords(ALICE)).toHaveLength(0);

    const retried = await kernel.ingest(requestEvent({ adapterId: 'local-todo', actionName: 'todo.rename', args: { id: 'todo-1', title: 'Durable write' } }));
    expect(retried.terminal).toBe('COMMIT');
    expect(todo.get('todo-1')?.title).toBe('Durable write');
    expect(kernel.getPermits(ALICE)).toHaveLength(1);
  });

  it('2. approval write-ahead failure keeps the proposal pending for a later confirmation', async () => {
    const todo = todoAdapter();
    const store = new ScriptedStore();
    const kernel = await Sluice.create({ store, providers: [todo], clock: () => T1 });
    const deferred = await kernel.ingest(requestEvent({ adapterId: 'local-todo', actionName: 'todo.delete', args: { id: 'todo-1' }, occurredAt: T0 }));
    expect(deferred.terminal).toBe('DEFERRED');
    const digest = kernel.getPendingProposals(ALICE)[0]!.proposalDigest;
    store.failAt.add(store.saves + 1);

    const failed = await kernel.ingest(decisionEvent(deferred.proposalId!, { expectedDigest: digest }));
    expect(failed.terminal).toBe('HANDOVER');
    expect(failed.code).toBe('INTENT_PERSISTENCE_FAILED');
    expect(todo.executeCount).toBe(0);
    expect(todo.get('todo-1')).toBeDefined();
    expect(kernel.getPermits(ALICE)).toHaveLength(0);
    expect(kernel.getPendingProposals(ALICE)).toHaveLength(1);

    const retried = await kernel.ingest(decisionEvent(deferred.proposalId!, { expectedDigest: digest }));
    expect(retried.terminal).toBe('COMMIT');
    expect(retried.code).toBe('PROPOSAL_EXECUTED');
    expect(todo.get('todo-1')).toBeUndefined();
  });

  it('3. a proposal persisted as executing surfaces as HANDOVER on restart instead of running twice', async () => {
    const todo = todoAdapter();
    const store = new ScriptedStore();
    const kernel = await Sluice.create({ store, providers: [todo], clock: () => T1 });
    const deferred = await kernel.ingest(requestEvent({ adapterId: 'local-todo', actionName: 'todo.delete', args: { id: 'todo-1' }, occurredAt: T0 }));
    const digest = kernel.getPendingProposals(ALICE)[0]!.proposalDigest;
    // Deferral save is #1, the approval intent is #2, and the final outcome save #3 fails like a crash after the side effect.
    store.failAt.add(store.saves + 2);

    await expect(kernel.ingest(decisionEvent(deferred.proposalId!, { expectedDigest: digest }))).rejects.toBeInstanceOf(StorageWriteError);
    expect(todo.get('todo-1')).toBeUndefined();

    const restartedTodo = todoAdapter();
    const recovered = await Sluice.create({ store: store.inner, providers: [restartedTodo], clock: () => T1 });
    expect(recovered.getPendingProposals(ALICE)).toHaveLength(0);
    const confirmation = await recovered.ingest(decisionEvent(deferred.proposalId!, { expectedDigest: digest }));
    expect(confirmation.terminal).toBe('HANDOVER');
    expect(confirmation.code).toBe('PROPOSAL_ALREADY_RESOLVED');
    expect(restartedTodo.executeCount).toBe(0);
    expect(recovered.getPermits(ALICE)).toHaveLength(1);
  });

  it('4. policy evaluator errors, malformed decisions, and invalid ttl resolve to a deny record', async () => {
    const todo = todoAdapter();
    let mode: 'throw' | 'async' | 'bad-ttl' | 'bad-shape' = 'throw';
    const evaluator = (): PolicyDecision => {
      if (mode === 'throw') throw new Error('policy source offline');
      if (mode === 'async') return Promise.resolve({ outcome: 'allow', code: 'ASYNC', reason: 'later' }) as unknown as PolicyDecision;
      if (mode === 'bad-ttl') return { outcome: 'require_approval', code: 'TTL', reason: 'bad ttl', ttlMs: 0 };
      return { outcome: 'ask', code: 'X', reason: 'unknown outcome' } as unknown as PolicyDecision;
    };
    const kernel = await Sluice.create({ providers: [todo], clock: () => T0, policyEvaluator: evaluator });
    const rename = () => requestEvent({ adapterId: 'local-todo', actionName: 'todo.rename', args: { id: 'todo-1', title: 'Try' } });

    mode = 'throw';
    const thrown = await kernel.ingest(rename());
    expect(thrown.terminal).toBe('BLOCKED');
    expect(thrown.code).toBe('POLICY_EVALUATOR_ERROR');

    mode = 'async';
    const asyncDecision = await kernel.ingest(rename());
    expect(asyncDecision.terminal).toBe('BLOCKED');
    expect(asyncDecision.code).toBe('POLICY_INVALID_DECISION');

    mode = 'bad-ttl';
    const badTtl = await kernel.ingest(rename());
    expect(badTtl.terminal).toBe('BLOCKED');
    expect(badTtl.code).toBe('POLICY_INVALID_TTL');

    mode = 'bad-shape';
    const badShape = await kernel.ingest(rename());
    expect(badShape.terminal).toBe('BLOCKED');
    expect(badShape.code).toBe('POLICY_INVALID_DECISION');

    expect(todo.executeCount).toBe(0);
    expect(kernel.getRunRecords(ALICE)).toHaveLength(4);
  });

  it('5. manifest confirmation floor overrides a permissive evaluator', async () => {
    const todo = todoAdapter([
      { id: 'todo-1', ownerId: ALICE.id, title: 'Initial task' },
      { id: 'todo-locked', ownerId: ALICE.id, title: 'Protected', locked: true },
    ]);
    const kernel = await Sluice.create({
      providers: [todo],
      clock: () => T0,
      policyEvaluator: () => ({ outcome: 'allow', code: 'PERMISSIVE', reason: 'Everything looks fine' }),
    });

    const del = await kernel.ingest(requestEvent({ adapterId: 'local-todo', actionName: 'todo.delete', args: { id: 'todo-1' } }));
    expect(del.terminal).toBe('DEFERRED');
    expect(del.code).toBe('MANIFEST_REQUIRES_APPROVAL');

    const locked = await kernel.ingest(requestEvent({ adapterId: 'local-todo', actionName: 'todo.rename', args: { id: 'todo-locked', title: 'Try' } }));
    expect(locked.terminal).toBe('DEFERRED');
    expect(locked.code).toBe('LOCKED_ENTITY');

    const rename = await kernel.ingest(requestEvent({ adapterId: 'local-todo', actionName: 'todo.rename', args: { id: 'todo-1', title: 'Allowed' } }));
    expect(rename.terminal).toBe('COMMIT');
    expect(todo.executeCount).toBe(1);
  });

  it('6. approval re-runs policy; a gated or denied action blocks while the proposal stays pending', async () => {
    let mode: 'defer' | 'deny' = 'defer';
    const todo = todoAdapter();
    const c = clock(T0);
    const kernel = await Sluice.create({
      providers: [todo],
      clock: c.clock,
      policyEvaluator: (): PolicyDecision =>
        mode === 'deny'
          ? { outcome: 'deny', code: 'POLICY_DENY_BY_RULE', reason: 'Rule changed' }
          : { outcome: 'require_approval', code: 'POLICY_DEFER', reason: 'Needs a human look' },
    });

    const deferred = await kernel.ingest(requestEvent({ adapterId: 'local-todo', actionName: 'todo.rename', args: { id: 'todo-1', title: 'Careful' } }));
    expect(deferred.terminal).toBe('DEFERRED');
    expect(deferred.code).toBe('POLICY_DEFER');
    const digest = kernel.getPendingProposals(ALICE)[0]!.proposalDigest;
    c.set(T1);

    const insufficient = await kernel.ingest(decisionEvent(deferred.proposalId!, { expectedDigest: digest }));
    expect(insufficient.terminal).toBe('BLOCKED');
    expect(insufficient.code).toBe('APPROVAL_INSUFFICIENT');
    expect(todo.executeCount).toBe(0);
    expect(kernel.getPendingProposals(ALICE)).toHaveLength(1);

    mode = 'deny';
    const denied = await kernel.ingest(decisionEvent(deferred.proposalId!, { expectedDigest: digest }));
    expect(denied.terminal).toBe('BLOCKED');
    expect(denied.code).toBe('POLICY_DENY_BY_RULE');
    expect(todo.executeCount).toBe(0);
    expect(todo.get('todo-1')?.title).toBe('Initial task');
    expect(kernel.getPendingProposals(ALICE)).toHaveLength(1);
  });

  it('7. policy ttlMs bounds the confirmation window', async () => {
    const todo = todoAdapter();
    const c = clock(T0);
    const kernel = await Sluice.create({
      providers: [todo],
      clock: c.clock,
      policyEvaluator: () => ({ outcome: 'require_approval', code: 'SHORT_WINDOW', reason: 'Short window', ttlMs: 60_000 }),
    });
    const deferred = await kernel.ingest(requestEvent({ adapterId: 'local-todo', actionName: 'todo.complete', args: { id: 'todo-1' } }));
    expect(deferred.terminal).toBe('DEFERRED');
    const pending = kernel.getPendingProposals(ALICE)[0]!;
    expect(pending.expiresAt).toBe('2026-01-10T09:01:00.000Z');

    c.set('2026-01-10T09:02:00.000Z');
    const late = await kernel.ingest(
      decisionEvent(deferred.proposalId!, { occurredAt: '2026-01-10T09:02:00.000Z', expectedDigest: pending.proposalDigest }),
    );
    expect(late.terminal).toBe('BLOCKED');
    expect(late.code).toBe('PROPOSAL_EXPIRED');
    expect(todo.executeCount).toBe(0);
  });

  it('8. ledger policy options are validated and timezone offsets shape quiet hours', async () => {
    await expect(Sluice.create({ policy: { maxActionsPerDay: -1 } })).rejects.toThrow(RangeError);
    await expect(Sluice.create({ policy: { quietHours: { startHour: 22, endHour: 22 } } })).rejects.toThrow(RangeError);
    await expect(Sluice.create({ policy: { quietHours: { startHour: 22, endHour: 8, utcOffsetMinutes: 2000 } } })).rejects.toThrow(RangeError);
    await expect(Sluice.create({ policy: { defaultProposalTtlMs: 0 } })).rejects.toThrow(RangeError);

    const c = clock('2026-01-10T14:30:00.000Z');
    const kernel = await Sluice.create({
      providers: [todoAdapter()],
      clock: c.clock,
      policy: { quietHours: { startHour: 22, endHour: 8, utcOffsetMinutes: 480 } },
    });
    const quiet = await kernel.ingest(
      observationEvent({
        occurredAt: '2026-01-10T14:30:00.000Z',
        observedVersion: 2,
        evidenceId: 'ev-1',
        data: { id: 'todo-1', title: 'Evening', done: false },
        proactiveNotify: true,
        reportKey: 'evening',
      }),
    );
    expect(quiet.terminal).toBe('SILENT');
    expect(quiet.code).toBe('QUIET_HOURS');

    c.set('2026-01-11T01:00:00.000Z');
    const morning = await kernel.ingest(
      observationEvent({
        occurredAt: '2026-01-11T01:00:00.000Z',
        observedVersion: 3,
        evidenceId: 'ev-2',
        data: { id: 'todo-1', title: 'Morning', done: false },
        proactiveNotify: true,
        reportKey: 'evening',
      }),
    );
    expect(morning.terminal).toBe('COMMIT');
    expect(morning.code).toBe('OBSERVATION_NOTIFIED');

    const alwaysOn = await Sluice.create({
      clock: () => '2026-01-10T23:30:00.000Z',
      policy: { quietHours: null },
    });
    const night = await alwaysOn.ingest(
      observationEvent({
        occurredAt: '2026-01-10T23:30:00.000Z',
        evidenceId: 'ev-3',
        proactiveNotify: true,
        reportKey: 'night',
      }),
    );
    expect(night.code).toBe('OBSERVATION_NOTIFIED');
  });

  it('9. integrityKey turns proposal digests into HMACs bound to the configured secret', async () => {
    const secret = 'kernel-integrity-secret-0123456789';
    const todo = todoAdapter();
    const store = new MemorySnapshotStore();
    const kernel = await Sluice.create({ store, providers: [todo], clock: () => T0, integrityKey: secret });
    const deferred = await kernel.ingest(requestEvent({ adapterId: 'local-todo', actionName: 'todo.complete', args: { id: 'todo-1' } }));
    expect(deferred.terminal).toBe('DEFERRED');
    const pending = kernel.getPendingProposals(ALICE)[0]!;
    expect(pending.proposalDigest).toMatch(/^[0-9a-f]{64}$/);

    // A kernel loaded with a different secret recomputes a different digest and flags the proposal as tampered.
    const wrongKeyTodo = todoAdapter();
    const wrongKeyKernel = await Sluice.create({
      store,
      providers: [wrongKeyTodo],
      clock: () => T1,
      integrityKey: 'different-secret-with-plenty-of-length',
    });
    const wrongApproval = await wrongKeyKernel.ingest(decisionEvent(deferred.proposalId!, { expectedDigest: pending.proposalDigest }));
    expect(wrongApproval.terminal).toBe('BLOCKED');
    expect(wrongApproval.code).toBe('TAMPERED_PROPOSAL');
    expect(wrongKeyTodo.executeCount).toBe(0);

    // With the matching secret, the same flow confirms and verifies normally.
    const matchingTodo = todoAdapter();
    const matchingKernel = await Sluice.create({ providers: [matchingTodo], clock: () => T1, integrityKey: secret });
    const deferredB = await matchingKernel.ingest(
      requestEvent({ adapterId: 'local-todo', actionName: 'todo.complete', args: { id: 'todo-1' }, occurredAt: T0 }),
    );
    const digestB = matchingKernel.getPendingProposals(ALICE)[0]!.proposalDigest;
    const approved = await matchingKernel.ingest(decisionEvent(deferredB.proposalId!, { expectedDigest: digestB }));
    expect(approved.terminal).toBe('COMMIT');
    expect(approved.code).toBe('PROPOSAL_EXECUTED');
    expect(matchingTodo.get('todo-1')?.done).toBe(true);

    await expect(Sluice.create({ integrityKey: 'too-short' })).rejects.toThrow(RangeError);
  });

  it('10. idempotency keys are scoped per principal and bound to their original payload', async () => {
    const todo = todoAdapter();
    const kernel = await Sluice.create({ providers: [todo], clock: () => T0 });
    const first = await kernel.ingest(
      requestEvent({ adapterId: 'local-todo', actionName: 'todo.rename', args: { id: 'todo-1', title: 'Alice edit' }, idempotencyKey: 'shared-key' }),
    );
    expect(first.terminal).toBe('COMMIT');

    const bob = await kernel.ingest(
      requestEvent({ adapterId: 'local-todo', actionName: 'todo.rename', args: { id: 'todo-2', title: 'Bob edit' }, idempotencyKey: 'shared-key', principal: BOB }),
    );
    expect(bob.terminal).toBe('COMMIT');
    expect(todo.get('todo-2')?.title).toBe('Bob edit');

    const conflicting = await kernel.ingest(
      requestEvent({ adapterId: 'local-todo', actionName: 'todo.rename', args: { id: 'todo-1', title: 'Different payload' }, idempotencyKey: 'shared-key' }),
    );
    expect(conflicting.terminal).toBe('BLOCKED');
    expect(conflicting.code).toBe('IDEMPOTENCY_KEY_CONFLICT');
    expect(todo.get('todo-1')?.title).toBe('Alice edit');

    const replay = await kernel.ingest(
      requestEvent({ adapterId: 'local-todo', actionName: 'todo.rename', args: { id: 'todo-1', title: 'Alice edit' }, idempotencyKey: 'shared-key' }),
    );
    expect(replay.terminal).toBe('SILENT');
    expect(replay.code).toBe('DUPLICATE_IDEMPOTENCY_KEY');
    expect(todo.executeCount).toBe(2);
  });

  it('11. scope grants match whole segments and accept only well-formed wildcard forms', async () => {
    const todo = todoAdapter();
    const kernel = await Sluice.create({ providers: [todo], clock: () => T0 });
    const malformed: Principal = { id: 'alice', role: 'owner', scopes: ['local:todo*'] };
    await expect(
      kernel.ingest(requestEvent({ adapterId: 'local-todo', actionName: 'todo.rename', args: { id: 'todo-1', title: 'X' }, principal: malformed })),
    ).rejects.toThrow();

    const namespaceOnly: Principal = { id: 'alice', role: 'owner', scopes: ['local'] };
    const denied = await kernel.ingest(
      requestEvent({ adapterId: 'local-todo', actionName: 'todo.rename', args: { id: 'todo-1', title: 'X' }, principal: namespaceOnly }),
    );
    expect(denied.terminal).toBe('BLOCKED');
    expect(denied.code).toBe('SCOPE_DENIED');

    const segmentGrant: Principal = { id: 'alice', role: 'owner', scopes: ['local:*'] };
    const allowed = await kernel.ingest(
      requestEvent({ adapterId: 'local-todo', actionName: 'todo.rename', args: { id: 'todo-1', title: 'Whole segment' }, principal: segmentGrant }),
    );
    expect(allowed.terminal).toBe('COMMIT');

    const globalGrant: Principal = { id: 'alice', role: 'owner', scopes: ['*'] };
    const globalOk = await kernel.ingest(
      requestEvent({ adapterId: 'local-todo', actionName: 'todo.rename', args: { id: 'todo-1', title: 'Global grant' }, principal: globalGrant }),
    );
    expect(globalOk.terminal).toBe('COMMIT');
    expect(todo.executeCount).toBe(2);
  });

  it('12. observation ownership, conflict, and role rules shape external fact records', async () => {
    const todo = todoAdapter();
    const kernel = await Sluice.create({ providers: [todo], clock: () => T0 });

    const observer: Principal = { id: 'observer-1', role: 'observer', scopes: ['local:todo'] };
    const denied = await kernel.ingest(observationEvent({ principal: observer, ownerId: observer.id }));
    expect(denied.terminal).toBe('BLOCKED');
    expect(denied.code).toBe('ROLE_DENIED');

    const recorded = await kernel.ingest(
      observationEvent({ observedVersion: 2, evidenceId: 'ev-1', data: { id: 'todo-1', title: 'Synced', done: false } }),
    );
    expect(recorded.terminal).toBe('COMMIT');
    expect(recorded.code).toBe('OBSERVATION_RECORDED');

    const conflict = await kernel.ingest(
      observationEvent({ observedVersion: 2, evidenceId: 'ev-2', data: { id: 'todo-1', title: 'Different', done: false } }),
    );
    expect(conflict.terminal).toBe('BLOCKED');
    expect(conflict.code).toBe('VERSION_DATA_CONFLICT');

    const bobTakeover = await kernel.ingest(observationEvent({ principal: BOB, ownerId: BOB.id, observedVersion: 3, evidenceId: 'ev-3' }));
    expect(bobTakeover.terminal).toBe('BLOCKED');
    expect(bobTakeover.code).toBe('ENTITY_OWNERSHIP_CONFLICT');

    const mismatchedOwner = await kernel.ingest(observationEvent({ ownerId: BOB.id, observedVersion: 3, evidenceId: 'ev-4' }));
    expect(mismatchedOwner.terminal).toBe('BLOCKED');
    expect(mismatchedOwner.code).toBe('ENTITY_OWNER_MISMATCH');

    const noEvidence = await kernel.ingest(observationEvent({ observedVersion: 3, evidenceId: '   ' }));
    expect(noEvidence.terminal).toBe('BLOCKED');
    expect(noEvidence.code).toBe('MISSING_EVIDENCE');

    const badVersion = await kernel.ingest(observationEvent({ observedVersion: -1, evidenceId: 'ev-5' }));
    expect(badVersion.terminal).toBe('BLOCKED');
    expect(badVersion.code).toBe('INVALID_VERSION');
  });

  it('13. manifest version or scope changes before confirmation supersede the pending proposal', async () => {
    const storeA = new MemorySnapshotStore();
    const kernelA = await Sluice.create({ store: storeA, providers: [todoAdapter()], clock: () => T0 });
    const deferred = await kernelA.ingest(requestEvent({ adapterId: 'local-todo', actionName: 'todo.complete', args: { id: 'todo-1' } }));
    const digest = kernelA.getPendingProposals(ALICE)[0]!.proposalDigest;

    const todoV2 = todoAdapter();
    const kernelV2 = await Sluice.create({
      store: storeA,
      providers: [variant(todoV2, { version: '2.0.0' })],
      clock: () => T1,
    });
    const versionChanged = await kernelV2.ingest(decisionEvent(deferred.proposalId!, { expectedDigest: digest }));
    expect(versionChanged.terminal).toBe('BLOCKED');
    expect(versionChanged.code).toBe('MANIFEST_VERSION_CHANGED');
    expect(todoV2.executeCount).toBe(0);
    expect(kernelV2.getPendingProposals(ALICE)).toHaveLength(0);

    const storeB = new MemorySnapshotStore();
    const kernelB = await Sluice.create({ store: storeB, providers: [todoAdapter()], clock: () => T0 });
    const deferredB = await kernelB.ingest(requestEvent({ adapterId: 'local-todo', actionName: 'todo.complete', args: { id: 'todo-1' } }));
    const digest2 = kernelB.getPendingProposals(ALICE)[0]!.proposalDigest;

    const todoScoped = todoAdapter();
    const kernelScoped = await Sluice.create({
      store: storeB,
      providers: [variant(todoScoped, { defaultScope: 'local:todo-v2' })],
      clock: () => T1,
    });
    const scopeChanged = await kernelScoped.ingest(decisionEvent(deferredB.proposalId!, { expectedDigest: digest2 }));
    expect(scopeChanged.terminal).toBe('BLOCKED');
    expect(scopeChanged.code).toBe('MANIFEST_SCOPE_CHANGED');
    expect(todoScoped.executeCount).toBe(0);
    expect(kernelScoped.getPendingProposals(ALICE)).toHaveLength(0);
  });

  it('14. a target deleted before confirmation supersedes the proposal and leaves external software as it is', async () => {
    const todo = todoAdapter();
    let present = true;
    const gated = variant(todo, {}, () => present);
    const c = clock(T0);
    const kernel = await Sluice.create({ providers: [gated], clock: c.clock });
    const deferred = await kernel.ingest(requestEvent({ adapterId: 'local-todo', actionName: 'todo.complete', args: { id: 'todo-1' } }));
    expect(deferred.terminal).toBe('DEFERRED');
    const digest = kernel.getPendingProposals(ALICE)[0]!.proposalDigest;

    present = false;
    c.set(T1);
    const gone = await kernel.ingest(decisionEvent(deferred.proposalId!, { expectedDigest: digest }));
    expect(gone.terminal).toBe('BLOCKED');
    expect(gone.code).toBe('TARGET_DELETED');
    expect(todo.executeCount).toBe(0);
    expect(kernel.getPendingProposals(ALICE)).toHaveLength(0);
  });

  it('15. a proposal that already has a permit reuses it and reports PERMIT_ALREADY_ISSUED', async () => {
    const todo = todoAdapter();
    const store = new MemorySnapshotStore();
    const c = clock(T0);
    const kernel = await Sluice.create({ store, providers: [todo], clock: c.clock });
    const deferred = await kernel.ingest(requestEvent({ adapterId: 'local-todo', actionName: 'todo.complete', args: { id: 'todo-1' } }));
    expect(deferred.terminal).toBe('DEFERRED');
    const digest = kernel.getPendingProposals(ALICE)[0]!.proposalDigest;

    const snap = (await store.load())!;
    snap.permits.push({
      permitId: 'perm_existing',
      proposalId: deferred.proposalId!,
      principalId: ALICE.id,
      scope: 'local:todo',
      adapterId: 'local-todo',
      actionName: 'todo.complete',
      manifestVersion: '1.0.0',
      proposalDigest: digest,
      epoch: 0,
      issuedAt: T0,
      expiresAt: '2026-01-10T09:15:00.000Z',
      consumedAt: T0,
    });
    snap.revision += 1;
    await store.save(snap);

    c.set(T1);
    const fresh = await Sluice.create({ store, providers: [todo], clock: c.clock });
    const result = await fresh.ingest(decisionEvent(deferred.proposalId!, { expectedDigest: digest }));
    expect(result.terminal).toBe('BLOCKED');
    expect(result.code).toBe('PERMIT_ALREADY_ISSUED');
    expect(todo.executeCount).toBe(0);
    expect(fresh.getPermits(ALICE)).toHaveLength(1);
  });

  it('16. file store enforces revision ordering so a stale writer stays behind committed state', async () => {
    const { mkdtemp, readFile, rm } = await import('node:fs/promises');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');
    const dir = await mkdtemp(join(tmpdir(), 'sluice-test-'));
    try {
      const file = join(dir, 'kernel.snapshot.json');
      const storeA = new SingleFileJsonStore(file);
      const storeB = new SingleFileJsonStore(file);
      const todoA = todoAdapter();
      const todoB = todoAdapter();
      const kernelA = await Sluice.create({ store: storeA, providers: [todoA], clock: () => T0 });
      const kernelB = await Sluice.create({ store: storeB, providers: [todoB], clock: () => T0 });

      const first = await kernelA.ingest(requestEvent({ adapterId: 'local-todo', actionName: 'todo.rename', args: { id: 'todo-1', title: 'A wins' } }));
      expect(first.terminal).toBe('COMMIT');

      const late = await kernelB.ingest(requestEvent({ adapterId: 'local-todo', actionName: 'todo.rename', args: { id: 'todo-1', title: 'B stale' } }));
      expect(late.terminal).toBe('HANDOVER');
      expect(late.code).toBe('INTENT_PERSISTENCE_FAILED');
      expect(todoB.executeCount).toBe(0);
      expect(todoB.get('todo-1')?.title).toBe('Initial task');

      const reloaded = await Sluice.create({ store: new SingleFileJsonStore(file), providers: [todoAdapter()], clock: () => T0 });
      expect(reloaded.getRunRecords(ALICE)).toHaveLength(1);
      expect((JSON.parse(await readFile(file, 'utf8')) as { revision: number }).revision).toBe(2);

      const stale = (await storeA.load())!;
      await kernelA.ingest(requestEvent({ adapterId: 'local-todo', actionName: 'todo.rename', args: { id: 'todo-1', title: 'A again' } }));
      stale.revision = 2;
      await expect(storeA.save(stale)).rejects.toBeInstanceOf(StorageConflictError);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('17. snapshot validation covers every collection and the run size ceiling', () => {
    type Mutable = Record<string, unknown>;
    const corrupt = (mutate: (snap: Mutable) => void): void => {
      const snap = createEmptySnapshot(T0) as unknown as Mutable;
      mutate(snap);
      expect(() => validateSnapshot(snap)).toThrow(StorageCorruptionError);
    };

    corrupt((s) => (s.runs as unknown[]).push({}));
    corrupt((s) => (s.permits as unknown[]).push({ permitId: 'perm_1' }));
    corrupt((s) => (s.epochs = { 'missing-separator': 1 }));
    corrupt((s) => (s.ledger = { dayKey: '2026-02-30', byPrincipal: {} }));
    corrupt((s) => {
      const fingerprintA = 'a'.repeat(64);
      s.idempotencyRecords = [
        { principalId: 'alice', key: 'k1', fingerprint: fingerprintA },
        { principalId: 'alice', key: 'k1', fingerprint: fingerprintA },
      ];
    });
    corrupt((s) => (s.runs = new Array<unknown>(MAX_SNAPSHOT_RUNS + 1).fill({})));
    expect(() => validateSnapshot(createEmptySnapshot(T0))).not.toThrow();
  });

  it('18. caller-owned observation data stays detached after ingest', async () => {
    const kernel = await Sluice.create({ clock: () => T0 });
    const data = { id: 'todo-1', title: 'From caller', done: false };
    const event = observationEvent({ observedVersion: 2, evidenceId: 'ev-1', data });
    const record = await kernel.ingest(event);
    expect(record.terminal).toBe('COMMIT');

    data.title = 'Mutated later';
    const stored = kernel.getSnapshot(ALICE)[0]!;
    expect(stored.data.title).toBe('From caller');
    expect(Object.isFrozen(stored.data)).toBe(true);
  });

  it('19. composite-key separators, prototype key names, and unknown event kinds stay bounded', async () => {
    const todo = todoAdapter();
    const store = new MemorySnapshotStore();
    const kernel = await Sluice.create({
      store,
      providers: [todo],
      clock: () => T0,
      policy: { maxActionsPerDay: 0 },
    });

    const prototypePrincipal = { id: 'toLocaleString', role: 'owner', scopes: ['local:todo'] } as unknown as Principal;
    await expect(
      kernel.ingest(
        requestEvent({ principal: prototypePrincipal, adapterId: 'local-todo', actionName: 'todo.rename', args: { id: 'todo-1', title: 'Denied' } }),
      ),
    ).rejects.toThrow(/Expected safe identifier for principal.id/);

    const colonPrincipal: Principal = { id: 'u::v', role: 'owner', scopes: ['local:todo'] };
    await expect(
      kernel.ingest(
        requestEvent({ principal: colonPrincipal, adapterId: 'local-todo', actionName: 'todo.rename', args: { id: 'todo-1', title: 'Denied' } }),
      ),
    ).rejects.toThrow(/Expected safe identifier for principal.id/);

    const trailingColonPrincipal: Principal = { id: 'u:', role: 'owner', scopes: ['local:todo'] };
    await expect(
      kernel.ingest(
        requestEvent({ principal: trailingColonPrincipal, adapterId: 'local-todo', actionName: 'todo.rename', args: { id: 'todo-1', title: 'Denied' } }),
      ),
    ).rejects.toThrow(/Expected safe identifier for principal.id/);

    const denied = await kernel.ingest(
      requestEvent({ adapterId: 'local-todo', actionName: 'todo.rename', args: { id: 'todo-1', title: 'Denied' } }),
    );
    expect(denied.terminal).toBe('HANDOVER');
    expect(denied.code).toBe('ACTION_BUDGET_EXHAUSTED');

    const unknownAction = await kernel.ingest(
      requestEvent({ adapterId: 'a/b', actionName: 'unknown', args: {} }),
    );
    expect(unknownAction.terminal).toBe('BLOCKED');
    expect(unknownAction.code).toBe('UNKNOWN_ACTION');
    expect(unknownAction.scope).toBe('global');

    const unknownEvent = (eventId: string, data: Record<string, unknown>): ActionRequestEvent =>
      ({
        ...requestEvent({ adapterId: 'local-todo', actionName: 'todo.rename', idempotencyKey: 'custom-key', args: {} }),
        eventId,
        kind: 'custom.foo',
        data,
      }) as unknown as ActionRequestEvent;

    const unknownFirst = await kernel.ingest(unknownEvent('evt_custom_1', { a: 1 }));
    expect(unknownFirst.terminal).toBe('BLOCKED');
    expect(unknownFirst.code).toBe('UNKNOWN_EVENT_KIND');

    // A retried delivery differs only in envelope metadata, so it stays a duplicate.
    const unknownRetry = await kernel.ingest(unknownEvent('evt_custom_2', { a: 1 }));
    expect(unknownRetry.terminal).toBe('SILENT');
    expect(unknownRetry.code).toBe('DUPLICATE_IDEMPOTENCY_KEY');
    expect(unknownRetry.scope).toBe('global');

    // The same key and eventId with a different payload is a conflict.
    const unknownConflict = await kernel.ingest(unknownEvent('evt_custom_1', { a: 2 }));
    expect(unknownConflict.terminal).toBe('BLOCKED');
    expect(unknownConflict.code).toBe('IDEMPOTENCY_KEY_CONFLICT');

    const persisted = await store.load();
    expect(persisted).not.toBeNull();
    expect(() => validateSnapshot(persisted)).not.toThrow();
  });
});
