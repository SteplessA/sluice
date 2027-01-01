import { describe, expect, it } from 'vitest';
import {
  SingleFileJsonStore,
  StorageCorruptionError,
  Sluice,
  cloneFrozen,
  sha256Canonical,
  type ActionRequestEvent,
  type CapabilityProvider,
  type EntitySnapshot,
  type ObservationEvent,
  type Principal,
  type ProposalDecisionEvent,
} from '../src/index.js';
import { LocalTodoAdapter } from '../src/adapters/todo_adapter.js';

const ALICE: Principal = { id: 'alice', role: 'owner', scopes: ['local:todo'] };
const BOB: Principal = { id: 'bob', role: 'owner', scopes: ['local:todo'] };
const SYSTEM: Principal = { id: 'scheduler-bot', role: 'system', scopes: ['local:todo'] };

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
  return `evt_${counter}`;
}

function requestEvent(
  overrides: Partial<ActionRequestEvent> & Pick<ActionRequestEvent, 'adapterId' | 'actionName' | 'args'>,
): ActionRequestEvent {
  return {
    kind: 'action.request',
    eventId: nextEventId(),
    idempotencyKey: `idem_${counter}`,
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
    idempotencyKey: `idem_${counter}`,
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
    idempotencyKey: `idem_${counter}`,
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

/** Mutable clock helper that advances the kernel's trusted time alongside event timestamps. */
function clock(start: string): { clock: () => string; set: (next: string) => void } {
  let now = start;
  return { clock: () => now, set: (next: string) => (now = next) };
}

describe('Sluice end-to-end and adversarial loop', () => {
  it('1. low-impact reversible action auto-executes and verifies external state', async () => {
    const todo = todoAdapter();
    const kernel = await Sluice.create({ providers: [todo], clock: () => T0 });
    const rec = await kernel.ingest(requestEvent({ adapterId: 'local-todo', actionName: 'todo.rename', args: { id: 'todo-1', title: 'Renamed' } }));
    expect(rec.terminal).toBe('COMMIT');
    expect(rec.code).toBe('EXECUTED');
    expect(rec.verification?.checked).toBe(true);
    expect(rec.verification?.ok).toBe(true);
    expect(todo.get('todo-1')?.title).toBe('Renamed');
    expect(rec.afterVersion).toBe(2);
    expect(rec.permitId).not.toBeNull();
  });

  it('2. high-impact action defers and survives restart with atomic JSON store', async () => {
    const { mkdtemp, readFile, rm } = await import('node:fs/promises');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');
    const dir = await mkdtemp(join(tmpdir(), 'sluice-test-'));
    try {
      const file = join(dir, 'kernel.snapshot.json');
      const todoA = todoAdapter();
      const kernelA = await Sluice.create({ store: new SingleFileJsonStore(file), providers: [todoA], clock: () => T0 });
      const deferred = await kernelA.ingest(requestEvent({ adapterId: 'local-todo', actionName: 'todo.delete', args: { id: 'todo-1' } }));
      expect(deferred.terminal).toBe('DEFERRED');
      expect(deferred.proposalId).toBeTruthy();
      expect(todoA.get('todo-1')).toBeDefined();
      expect(todoA.executeCount).toBe(0);

      const raw = JSON.parse(await readFile(file, 'utf8')) as { proposals: Array<{ id: string; status: string }> };
      expect(raw.proposals[0]?.status).toBe('pending');

      const todoB = todoAdapter();
      const kernelB = await Sluice.create({ store: new SingleFileJsonStore(file), providers: [todoB], clock: () => '2026-01-10T09:03:00.000Z' });
      const pending = kernelB.getPendingProposals(ALICE);
      expect(pending).toHaveLength(1);
      expect(pending[0]?.id).toBe(deferred.proposalId);

      const committed = await kernelB.ingest(decisionEvent(deferred.proposalId!, { occurredAt: '2026-01-10T09:03:00.000Z', expectedDigest: pending[0]?.proposalDigest }));
      expect(committed.terminal).toBe('COMMIT');
      expect(committed.code).toBe('PROPOSAL_EXECUTED');
      expect(committed.proposalId).toBe(deferred.proposalId);
      expect(committed.verification?.ok).toBe(true);
      expect(committed.verification?.checked).toBe(true);
      expect(todoB.get('todo-1')).toBeUndefined();
      expect(committed.afterVersion).toBeNull();
      expect(kernelB.getPermits(ALICE)).toHaveLength(1);
      expect(kernelB.getPendingProposals(ALICE)).toHaveLength(0);
      // The verified deletion removes the stale entity snapshot from the kernel's projections.
      expect(kernelB.getSnapshot(ALICE)).toHaveLength(0);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('3. replaying an approval event is ignored by idempotency key and by terminal proposal state', async () => {
    const todo = todoAdapter();
    const kernel = await Sluice.create({ providers: [todo], clock: () => T1 });
    const created = await kernel.ingest(requestEvent({ adapterId: 'local-todo', actionName: 'todo.complete', args: { id: 'todo-1' }, occurredAt: T0 }));
    expect(created.terminal).toBe('DEFERRED');
    const digest = kernel.getPendingProposals(ALICE)[0]!.proposalDigest;

    const approve = decisionEvent(created.proposalId!, { expectedDigest: digest });
    const first = await kernel.ingest(approve);
    expect(first.terminal).toBe('COMMIT');
    expect(todo.executeCount).toBe(1);

    const replaySame = await kernel.ingest(approve);
    expect(replaySame.terminal).toBe('SILENT');
    expect(replaySame.code).toBe('DUPLICATE_IDEMPOTENCY_KEY');
    expect(todo.executeCount).toBe(1);

    const replayFreshKey = await kernel.ingest(decisionEvent(created.proposalId!, { expectedDigest: digest }));
    expect(replayFreshKey.terminal).toBe('BLOCKED');
    expect(replayFreshKey.code).toBe('PROPOSAL_ALREADY_RESOLVED');
    expect(todo.executeCount).toBe(1);
    expect(kernel.getPermits(ALICE)).toHaveLength(1);
  });

  it('4. optimistic lock blocks execution if external software changed the entity version', async () => {
    const todo = todoAdapter();
    const c = clock(T0);
    const kernel = await Sluice.create({ providers: [todo], clock: c.clock });
    const deferred = await kernel.ingest(requestEvent({ adapterId: 'local-todo', actionName: 'todo.complete', args: { id: 'todo-1' } }));
    expect(deferred.terminal).toBe('DEFERRED');
    expect(deferred.beforeVersion).toBe(1);

    todo.externalMutate('todo-1', { title: 'Edited elsewhere' });
    c.set(T1);
    const digest = kernel.getPendingProposals(ALICE)[0]!.proposalDigest;
    const stale = await kernel.ingest(decisionEvent(deferred.proposalId!, { occurredAt: T1, expectedDigest: digest }));
    expect(stale.terminal).toBe('BLOCKED');
    expect(stale.code).toBe('STALE_ENTITY_VERSION');
    expect(todo.executeCount).toBe(0);
    expect(todo.get('todo-1')?.done).toBe(false);
    expect(kernel.getPermits(ALICE)).toHaveLength(0);
  });

  it('5. caller-supplied expectedDigest mismatch blocks and leaves external software as it is', async () => {
    const todo = todoAdapter();
    const kernel = await Sluice.create({ providers: [todo], clock: () => T1 });
    const deferred = await kernel.ingest(requestEvent({ adapterId: 'local-todo', actionName: 'todo.complete', args: { id: 'todo-1' }, occurredAt: T0 }));
    const bad = await kernel.ingest(decisionEvent(deferred.proposalId!, { expectedDigest: '0'.repeat(64) }));
    expect(bad.terminal).toBe('BLOCKED');
    expect(bad.code).toBe('DIGEST_MISMATCH');
    expect(todo.executeCount).toBe(0);

    const pending = kernel.getPendingProposals(ALICE);
    expect(pending).toHaveLength(1);
    expect(pending[0]?.args).toEqual({ id: 'todo-1' });
    expect(pending[0]?.beforeSnapshot?.ownerId).toBe(ALICE.id);
    expect(pending[0]?.redacted).toBe(false);
    const ok = await kernel.ingest(decisionEvent(deferred.proposalId!, { expectedDigest: pending[0]!.proposalDigest }));
    expect(ok.terminal).toBe('COMMIT');
  });

  it('6. tampered persisted proposal fields are detected via the full proposal digest', async () => {
    const { mkdtemp, readFile, rm, writeFile } = await import('node:fs/promises');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');
    const dir = await mkdtemp(join(tmpdir(), 'sluice-test-'));
    try {
      const file = join(dir, 'kernel.snapshot.json');
      const todo = todoAdapter();
      const kernel = await Sluice.create({ store: new SingleFileJsonStore(file), providers: [todo], clock: () => T0 });
      const deferred = await kernel.ingest(requestEvent({ adapterId: 'local-todo', actionName: 'todo.complete', args: { id: 'todo-1' } }));
      expect(deferred.terminal).toBe('DEFERRED');

      const raw = JSON.parse(await readFile(file, 'utf8')) as {
        proposals: Array<{ args: Record<string, unknown>; proposalDigest: string; expectedEntityVersion: number | null }>;
      };
      raw.proposals[0]!.args = { id: 'todo-2' };
      await writeFile(file, JSON.stringify(raw), 'utf8');

      const kernel2 = await Sluice.create({ store: new SingleFileJsonStore(file), providers: [todo], clock: () => '2026-01-10T09:04:00.000Z' });
      const shownDigest = kernel2.getPendingProposals(ALICE)[0]!.proposalDigest;
      const tampered = await kernel2.ingest(decisionEvent(deferred.proposalId!, { occurredAt: '2026-01-10T09:04:00.000Z', expectedDigest: shownDigest }));
      expect(tampered.terminal).toBe('BLOCKED');
      expect(tampered.code).toBe('TAMPERED_PROPOSAL');
      expect(todo.executeCount).toBe(0);
      expect(todo.get('todo-2')?.done).toBe(false);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('7. expired proposal is blocked against kernel time, marked expired, and leaves the pending list', async () => {
    const todo = todoAdapter();
    const c = clock(T0);
    const kernel = await Sluice.create({ providers: [todo], clock: c.clock });
    const deferred = await kernel.ingest(requestEvent({ adapterId: 'local-todo', actionName: 'todo.complete', args: { id: 'todo-1' } }));
    expect(deferred.terminal).toBe('DEFERRED');

    // The kernel's trusted clock governs the validity window regardless of the caller-supplied event time.
    const digest = kernel.getPendingProposals(ALICE)[0]!.proposalDigest;
    c.set('2026-01-10T09:20:00.000Z');
    const expired = await kernel.ingest(decisionEvent(deferred.proposalId!, { occurredAt: T0, expectedDigest: digest }));
    expect(expired.terminal).toBe('BLOCKED');
    expect(expired.code).toBe('PROPOSAL_EXPIRED');
    expect(todo.executeCount).toBe(0);
    expect(kernel.getPendingProposals(ALICE)).toHaveLength(0);
    expect(kernel.getPendingProposals(BOB)).toHaveLength(0);
    const again = await kernel.ingest(decisionEvent(deferred.proposalId!, { occurredAt: '2026-01-10T09:21:00.000Z', expectedDigest: digest }));
    expect(again.code).toBe('PROPOSAL_ALREADY_RESOLVED');
  });

  it('8. rejecting a proposal records the human decision and leaves external software as it is', async () => {
    const todo = todoAdapter();
    const kernel = await Sluice.create({ providers: [todo], clock: () => T1 });
    const deferred = await kernel.ingest(requestEvent({ adapterId: 'local-todo', actionName: 'todo.delete', args: { id: 'todo-1' }, occurredAt: T0 }));
    const rejected = await kernel.ingest(decisionEvent(deferred.proposalId!, { decision: 'reject', note: 'Keep it' }));
    expect(rejected.terminal).toBe('BLOCKED');
    expect(rejected.code).toBe('PROPOSAL_REJECTED');
    expect(rejected.summary).toContain('Keep it');
    expect(todo.get('todo-1')).toBeDefined();
    expect(todo.executeCount).toBe(0);
    const late = await kernel.ingest(decisionEvent(deferred.proposalId!));
    expect(late.code).toBe('PROPOSAL_ALREADY_RESOLVED');
  });

  it('9. a newer accepted supersedePending instruction invalidates older pending proposals in that scope only', async () => {
    const todo = todoAdapter();
    const kernel = await Sluice.create({ providers: [todo], clock: () => T0 });
    const old = await kernel.ingest(requestEvent({ adapterId: 'local-todo', actionName: 'todo.complete', args: { id: 'todo-1' } }));
    expect(old.terminal).toBe('DEFERRED');
    const oldDigest = kernel.getPendingProposals(ALICE)[0]!.proposalDigest;

    // A blocked newer request leaves the earlier pending proposal untouched.
    const blocked = await kernel.ingest(
      requestEvent({
        adapterId: 'local-todo',
        actionName: 'todo.rename',
        args: { id: 'missing-entity', title: 'Bad target' },
        supersedePending: true,
        principal: SYSTEM,
      }),
    );
    expect(blocked.terminal).toBe('BLOCKED');
    expect(kernel.getPendingProposals(ALICE)).toHaveLength(1);

    const newer = await kernel.ingest(
      requestEvent({ adapterId: 'local-todo', actionName: 'todo.rename', args: { id: 'todo-1', title: 'Second thought' }, supersedePending: true }),
    );
    expect(newer.terminal).toBe('COMMIT');
    expect(kernel.getPendingProposals(ALICE)).toHaveLength(0);
    const stale = await kernel.ingest(decisionEvent(old.proposalId!, { expectedDigest: oldDigest }));
    expect(stale.terminal).toBe('BLOCKED');
    expect(stale.code).toBe('STALE_EPOCH');
    expect(todo.get('todo-1')?.done).toBe(false);
  });

  it('10. strict argument validation rejects undeclared, missing, wrong-type, and prototype keys', async () => {
    const todo = todoAdapter();
    const kernel = await Sluice.create({ providers: [todo], clock: () => T0 });

    const unexpected = await kernel.ingest(requestEvent({ adapterId: 'local-todo', actionName: 'todo.rename', args: { id: 'todo-1', title: 'Hi', extra: 'nope' } }));
    expect(unexpected.code).toBe('UNEXPECTED_ARG');
    const missing = await kernel.ingest(requestEvent({ adapterId: 'local-todo', actionName: 'todo.rename', args: { id: 'todo-1' } }));
    expect(missing.code).toBe('MISSING_ARG');
    const wrongType = await kernel.ingest(requestEvent({ adapterId: 'local-todo', actionName: 'todo.rename', args: { id: 'todo-1', title: 123 } }));
    expect(wrongType.code).toBe('INVALID_ARG_TYPE');
    const protoPayload = Object.create({ extra: 'global pollution' }) as Record<string, unknown>;
    Object.assign(protoPayload, { id: 'todo-1', title: 'ok' });
    await expect(kernel.ingest(requestEvent({ adapterId: 'local-todo', actionName: 'todo.rename', args: protoPayload }))).rejects.toThrow(TypeError);
    const polluted = await kernel.ingest(requestEvent({ adapterId: 'local-todo', actionName: 'todo.rename', args: JSON.parse('{"id":"todo-1","title":"ok","__proto__":{"a":1}}') as Record<string, unknown> }));
    expect(polluted.code).toBe('RESERVED_ARG_KEY');
    const notObject = await kernel.ingest(requestEvent({ adapterId: 'local-todo', actionName: 'todo.rename', args: [] as unknown as Record<string, unknown> }));
    expect(notObject.code).toBe('INVALID_ARGS');
    expect(todo.executeCount).toBe(0);
  });

  it('11. principal isolation separates approvals, entities, and read views', async () => {
    const todo = todoAdapter();
    const kernel = await Sluice.create({ providers: [todo], clock: () => T0 });
    const aliceProposal = await kernel.ingest(requestEvent({ adapterId: 'local-todo', actionName: 'todo.complete', args: { id: 'todo-1' }, principal: ALICE }));
    expect(aliceProposal.terminal).toBe('DEFERRED');

    const bobApprove = await kernel.ingest(decisionEvent(aliceProposal.proposalId!, { principal: BOB }));
    expect(bobApprove.terminal).toBe('BLOCKED');
    expect(bobApprove.code).toBe('APPROVAL_UNAUTHORIZED');

    const bobRead = await kernel.ingest(requestEvent({ adapterId: 'local-todo', actionName: 'todo.rename', args: { id: 'todo-1', title: 'Hijacked' }, principal: BOB }));
    expect(bobRead.terminal).toBe('BLOCKED');
    expect(bobRead.code).toBe('ENTITY_OWNER_MISMATCH');

    // Give Bob a successful read of his own entity so the view is positively populated.
    const bobOwn = await kernel.ingest(requestEvent({ adapterId: 'local-todo', actionName: 'todo.rename', args: { id: 'todo-2', title: 'Bob owns this' }, principal: BOB }));
    expect(bobOwn.terminal).toBe('COMMIT');
    const aliceView = kernel.getSnapshot(ALICE);
    const bobView = kernel.getSnapshot(BOB);
    expect(aliceView).toHaveLength(1);
    expect(bobView.length).toBeGreaterThanOrEqual(1);
    expect(bobView.every((e) => e.ownerId === BOB.id)).toBe(true);
    expect(aliceView.every((e) => e.ownerId === ALICE.id)).toBe(true);
    expect(bobView.some((e) => e.ref.entityId === 'todo-2')).toBe(true);
    expect(kernel.getPendingProposals(BOB)).toHaveLength(0);
    expect(kernel.getRunRecords(BOB).every((r) => r.principalId === BOB.id)).toBe(true);
    expect(kernel.getRunRecords(BOB).length).toBeGreaterThan(0);
    expect(kernel.getPermits(BOB)).toHaveLength(1);
    expect(kernel.getPermits(ALICE)).toHaveLength(0);

    const observer: Principal = { id: 'observer-1', role: 'observer', scopes: ['local:todo'] };
    const obsAction = await kernel.ingest(requestEvent({ adapterId: 'local-todo', actionName: 'todo.rename', args: { id: 'todo-1', title: 'No' }, principal: observer }));
    expect(obsAction.code).toBe('ROLE_DENIED');
    const observerList = await kernel.ingest(requestEvent({ adapterId: 'local-todo', actionName: 'todo.list', args: {}, principal: observer }));
    expect(observerList.terminal).toBe('COMMIT');

    const noScope: Principal = { id: 'bob', role: 'owner', scopes: ['other:scope'] };
    const denied = await kernel.ingest(requestEvent({ adapterId: 'local-todo', actionName: 'todo.rename', args: { id: 'todo-1', title: 'No' }, principal: noScope }));
    expect(denied.code).toBe('SCOPE_DENIED');
  });

  it('12. failing adapters and verification mismatches surface as HANDOVER with a consumed permit', async () => {
    let mode: 'throw' | 'return-false' | 'read-fail' | 'tamper-ref' | 'malformed-read' = 'throw';
    const flaky: CapabilityProvider = {
      adapterId: 'flaky',
      listManifests: () => [
        {
          adapterId: 'flaky',
          actionName: 'flaky.run',
          version: '1.0.0',
          description: 'Behaviour preset for failure containment checks',
          readOnly: false,
          reversibility: 'reversible',
          impact: 'low',
          idempotent: false,
          defaultScope: 'local:flaky',
          targetEntity: { entityType: 'thing', idParam: 'id' },
          params: { id: { type: 'string', minLength: 1, maxLength: 32 } },
          allowedRoles: ['owner'],
          requiresApproval: false,
          verifyMode: 'present',
        },
      ],
      readEntity: (ref) => {
        if (mode === 'read-fail') throw new Error('upstream unreachable');
        if (mode === 'malformed-read') return { ref, version: 'v1' } as unknown as EntitySnapshot;
        return {
          ref,
          version: 1,
          ownerId: 'alice',
          scope: 'local:flaky',
          data: { id: ref.entityId },
          observedAt: T0,
        };
      },
      execute: () => {
        if (mode === 'throw') throw new Error('boom from adapter');
        if (mode === 'return-false') return { ok: false, errorCode: 'ADAPTER_DECLINED', errorMessage: 'declined' };
        if (mode === 'tamper-ref') {
          return { ok: true, affectedRef: { adapterId: 'flaky', entityType: 'thing', entityId: 'other-entity' }, afterVersion: 2 };
        }
        return { ok: true, affectedRef: { adapterId: 'flaky', entityType: 'thing', entityId: 'thing-1' }, afterVersion: 2 };
      },
    };
    const kernel = await Sluice.create({ providers: [flaky], clock: () => T0 });
    const principal: Principal = { id: 'alice', role: 'owner', scopes: ['local:flaky'] };

    mode = 'throw';
    const thrown = await kernel.ingest(requestEvent({ adapterId: 'flaky', actionName: 'flaky.run', args: { id: 'thing-1' }, principal }));
    expect(thrown.terminal).toBe('HANDOVER');
    expect(thrown.code).toBe('ADAPTER_THREW');
    expect(thrown.summary).toContain('boom from adapter');
    expect(thrown.permitId).not.toBeNull();
    expect(kernel.getPermits(principal).find((p) => p.permitId === thrown.permitId)?.consumedAt).not.toBeNull();

    mode = 'return-false';
    const declined = await kernel.ingest(requestEvent({ adapterId: 'flaky', actionName: 'flaky.run', args: { id: 'thing-1' }, principal }));
    expect(declined.terminal).toBe('HANDOVER');
    expect(declined.code).toBe('ADAPTER_DECLINED');

    mode = 'tamper-ref';
    const tampered = await kernel.ingest(requestEvent({ adapterId: 'flaky', actionName: 'flaky.run', args: { id: 'thing-1' }, principal }));
    expect(tampered.terminal).toBe('HANDOVER');
    expect(tampered.code).toBe('VERIFICATION_FAILED');
    expect(tampered.verification?.ok).toBe(false);

    mode = 'malformed-read';
    const malformed = await kernel.ingest(requestEvent({ adapterId: 'flaky', actionName: 'flaky.run', args: { id: 'thing-1' }, principal }));
    expect(malformed.terminal).toBe('HANDOVER');
    expect(malformed.code).toBe('UPSTREAM_READ_INVALID');

    mode = 'read-fail';
    const readFail = await kernel.ingest(requestEvent({ adapterId: 'flaky', actionName: 'flaky.run', args: { id: 'thing-1' }, principal }));
    expect(readFail.terminal).toBe('HANDOVER');
    expect(readFail.code).toBe('UPSTREAM_READ_FAILED');
    expect(kernel.getRunRecords(principal)).toHaveLength(5);
    expect(kernel.getPermits(principal)).toHaveLength(3);
  });

  it('13. read views are deep-frozen copies and caller-held event data stays detached', async () => {
    const todo = todoAdapter();
    const kernel = await Sluice.create({ providers: [todo], clock: () => T0 });
    await kernel.ingest(requestEvent({ adapterId: 'local-todo', actionName: 'todo.rename', args: { id: 'todo-1', title: 'Original' } }));
    await kernel.ingest(requestEvent({ adapterId: 'local-todo', actionName: 'todo.complete', args: { id: 'todo-1' } }));

    const snapshot = kernel.getSnapshot(ALICE);
    expect(snapshot.length).toBe(1);
    expect(Object.isFrozen(snapshot)).toBe(true);
    const entity = snapshot[0]!;
    expect(Object.isFrozen(entity)).toBe(true);
    expect(Object.isFrozen(entity.data)).toBe(true);
    expect(() => {
      (entity.data as Record<string, unknown>).title = 'Hacked';
    }).toThrow(TypeError);

    const records = kernel.getRunRecords(ALICE);
    expect(Object.isFrozen(records)).toBe(true);
    expect(Object.isFrozen(records[0])).toBe(true);
    expect(() => {
      (records[0] as unknown as { terminal: string }).terminal = 'BLOCKED';
    }).toThrow(TypeError);
    expect(kernel.getRunRecords(ALICE)[0]!.terminal).toBe('COMMIT');

    // Caller-held args and nested objects are detached from stored proposals.
    const args = { id: 'todo-1' };
    const deferred = await kernel.ingest(requestEvent({ adapterId: 'local-todo', actionName: 'todo.complete', args }));
    expect(deferred.terminal).toBe('DEFERRED');
    args.id = 'mutated-elsewhere';
    const pending = kernel.getPendingProposals(ALICE).find((p) => p.id === deferred.proposalId)!;
    expect(pending.args).toEqual({ id: 'todo-1' });
    expect(pending.proposalDigest).not.toBe(sha256Canonical({ id: 'todo-1' }));
    expect(Object.isFrozen(pending)).toBe(true);
    expect(Object.isFrozen(pending.args)).toBe(true);
    expect(pending.proposalDigest).toHaveLength(64);
  });

  it('14. observations record external facts, honour version rules, and respect quiet hours and daily caps', async () => {
    const todo = todoAdapter();
    const c = clock(T0);
    const policy = { quietHours: { startHour: 22, endHour: 8 }, maxProactiveNotificationsPerDay: 1 };
    const kernel = await Sluice.create({ providers: [todo], clock: c.clock, policy });

    const normal = await kernel.ingest(observationEvent({ observedVersion: 1, evidenceId: 'ev-1' }));
    expect(normal.terminal).toBe('COMMIT');
    expect(normal.code).toBe('OBSERVATION_RECORDED');

    const dup = await kernel.ingest(observationEvent({ observedVersion: 1, evidenceId: 'ev-2' }));
    expect(dup.terminal).toBe('SILENT');
    expect(dup.code).toBe('NO_STATE_CHANGE');

    const stale = await kernel.ingest(observationEvent({ observedVersion: 0, evidenceId: 'ev-3' }));
    expect(stale.code).toBe('STALE_OBSERVATION');

    c.set('2026-01-10T23:30:00.000Z');
    const quiet = await kernel.ingest(observationEvent({
      occurredAt: '2026-01-10T23:30:00.000Z',
      observedVersion: 2,
      evidenceId: 'ev-4',
      data: { id: 'todo-1', title: 'Night update', done: false },
      proactiveNotify: true,
      reportKey: 'night-report',
    }));
    expect(quiet.terminal).toBe('SILENT');
    expect(quiet.code).toBe('QUIET_HOURS');
    expect(kernel.getSnapshot(ALICE).find((e) => e.ref.entityId === 'todo-1')?.data.title).toBe('Night update');

    // The suppressed report key stays unused, so it is delivered on the next daytime window.
    c.set('2026-01-11T09:00:00.000Z');
    const firstNotify = await kernel.ingest(observationEvent({
      occurredAt: '2026-01-11T09:00:00.000Z',
      observedVersion: 3,
      evidenceId: 'ev-5',
      data: { id: 'todo-1', title: 'Morning update', done: false },
      proactiveNotify: true,
      reportKey: 'morning-report',
    }));
    expect(firstNotify.terminal).toBe('COMMIT');
    expect(firstNotify.code).toBe('OBSERVATION_NOTIFIED');

    const capped = await kernel.ingest(observationEvent({
      occurredAt: '2026-01-11T09:01:00.000Z',
      observedVersion: 4,
      evidenceId: 'ev-6',
      data: { id: 'todo-1', title: 'Second update', done: false },
      proactiveNotify: true,
      reportKey: 'morning-report-2',
    }));
    expect(capped.terminal).toBe('SILENT');
    expect(capped.code).toBe('INTERRUPTION_BUDGET_EXHAUSTED');

    const dupKey = await kernel.ingest(observationEvent({
      occurredAt: '2026-01-11T09:02:00.000Z',
      observedVersion: 5,
      evidenceId: 'ev-7',
      data: { id: 'todo-1', title: 'Repeat report', done: false },
      proactiveNotify: true,
      reportKey: 'morning-report',
    }));
    expect(dupKey.code).toBe('DUPLICATE_REPORT');

    // A new UTC day clears per-principal daily caps and delivered report keys.
    c.set('2026-01-12T09:00:00.000Z');
    const nextDay = await kernel.ingest(observationEvent({
      occurredAt: '2026-01-12T09:00:00.000Z',
      observedVersion: 6,
      evidenceId: 'ev-8',
      data: { id: 'todo-1', title: 'Next day', done: false },
      proactiveNotify: true,
      reportKey: 'morning-report',
    }));
    expect(nextDay.code).toBe('OBSERVATION_NOTIFIED');
  });

  it('14b. proactive retries that repeat the current snapshot still consult the interruption gate', async () => {
    const todo = todoAdapter();
    const c = clock(T0);
    const policy = { quietHours: { startHour: 22, endHour: 8 }, maxProactiveNotificationsPerDay: 1 };
    const kernel = await Sluice.create({ providers: [todo], clock: c.clock, policy });

    c.set('2026-01-10T23:30:00.000Z');
    const quiet = await kernel.ingest(observationEvent({
      occurredAt: '2026-01-10T23:30:00.000Z',
      observedVersion: 1,
      evidenceId: 'ev-1',
      proactiveNotify: true,
      reportKey: 'night-report',
    }));
    expect(quiet.terminal).toBe('SILENT');
    expect(quiet.code).toBe('QUIET_HOURS');

    // The next open window retries the unchanged state with a fresh idempotency key.
    c.set('2026-01-11T09:00:00.000Z');
    const notified = await kernel.ingest(observationEvent({
      occurredAt: '2026-01-11T09:00:00.000Z',
      observedVersion: 1,
      evidenceId: 'ev-2',
      proactiveNotify: true,
      reportKey: 'night-report',
    }));
    expect(notified.terminal).toBe('COMMIT');
    expect(notified.code).toBe('OBSERVATION_NOTIFIED');
    expect(notified.beforeVersion).toBe(1);
    expect(notified.afterVersion).toBe(1);
    expect(kernel.getSnapshot(ALICE).find((e) => e.ref.entityId === 'todo-1')?.version).toBe(1);

    // The delivered report key is spent for the day.
    const again = await kernel.ingest(observationEvent({
      occurredAt: '2026-01-11T09:01:00.000Z',
      observedVersion: 1,
      evidenceId: 'ev-3',
      proactiveNotify: true,
      reportKey: 'night-report',
    }));
    expect(again.terminal).toBe('SILENT');
    expect(again.code).toBe('DUPLICATE_REPORT');

    // Quiet observations that repeat the snapshot still short-circuit.
    const quietRepeat = await kernel.ingest(observationEvent({
      occurredAt: '2026-01-11T09:02:00.000Z',
      observedVersion: 1,
      evidenceId: 'ev-4',
    }));
    expect(quietRepeat.code).toBe('NO_STATE_CHANGE');
  });

  it('15. daily action budget is per principal and rolls over on the next UTC day', async () => {
    const todo = todoAdapter();
    const c = clock(T0);
    const kernel = await Sluice.create({ providers: [todo], clock: c.clock, policy: { maxActionsPerDay: 1 } });
    const first = await kernel.ingest(requestEvent({ adapterId: 'local-todo', actionName: 'todo.rename', args: { id: 'todo-1', title: 'One' } }));
    expect(first.terminal).toBe('COMMIT');

    const second = await kernel.ingest(requestEvent({ adapterId: 'local-todo', actionName: 'todo.rename', args: { id: 'todo-1', title: 'Two' } }));
    expect(second.terminal).toBe('HANDOVER');
    expect(second.code).toBe('ACTION_BUDGET_EXHAUSTED');
    expect(todo.get('todo-1')?.title).toBe('One');

    // Bob keeps his own budget.
    const bob = await kernel.ingest(requestEvent({ adapterId: 'local-todo', actionName: 'todo.rename', args: { id: 'todo-2', title: 'Bob edit' }, principal: BOB }));
    expect(bob.terminal).toBe('COMMIT');

    // A backwards timestamp keeps Alice's counter intact.
    const backwards = await kernel.ingest(
      requestEvent({ adapterId: 'local-todo', actionName: 'todo.rename', args: { id: 'todo-1', title: 'Backwards' }, occurredAt: '2026-01-09T09:00:00.000Z' }),
    );
    expect(backwards.code).toBe('ACTION_BUDGET_EXHAUSTED');

    c.set('2026-01-11T09:00:00.000Z');
    const nextDay = await kernel.ingest(
      requestEvent({ adapterId: 'local-todo', actionName: 'todo.rename', args: { id: 'todo-1', title: 'Two' }, occurredAt: '2026-01-11T09:00:00.000Z' }),
    );
    expect(nextDay.terminal).toBe('COMMIT');
    expect(todo.get('todo-1')?.title).toBe('Two');
  });

  it('16. corrupted snapshots fail loudly, stay untouched on disk, and surface as explicit errors', async () => {
    const { mkdtemp, readFile, rm, writeFile } = await import('node:fs/promises');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');
    const dir = await mkdtemp(join(tmpdir(), 'sluice-test-'));
    try {
      const file = join(dir, 'corrupt.json');
      await writeFile(file, '{ not valid json', 'utf8');
      const store = new SingleFileJsonStore(file);
      await expect(store.load()).rejects.toBeInstanceOf(StorageCorruptionError);
      await expect(Sluice.create({ store })).rejects.toBeInstanceOf(StorageCorruptionError);
      expect(await readFile(file, 'utf8')).toBe('{ not valid json');

      await writeFile(file, JSON.stringify({ schemaVersion: 99 }), 'utf8');
      await expect(store.load()).rejects.toBeInstanceOf(StorageCorruptionError);

      const base = {
        schemaVersion: 3,
        revision: 1,
        seq: 0,
        epochs: {},
        entities: { 'bad::key': 'not-an-entity' },
        proposals: [],
        permits: [],
        delegations: [],
        runs: [],
        idempotencyRecords: [],
        ledger: { dayKey: '2026-01-10', byPrincipal: {} },
      };
      await writeFile(file, JSON.stringify(base), 'utf8');
      await expect(store.load()).rejects.toBeInstanceOf(StorageCorruptionError);
      const { mkdir, readdir } = await import('node:fs/promises');
      await mkdir(join(dir, 'nested'), { recursive: true });
      const nestedFile = join(dir, 'nested', 'snap.json');
      await writeFile(nestedFile, JSON.stringify(base), 'utf8');
      await expect(new SingleFileJsonStore(nestedFile).load()).rejects.toBeInstanceOf(StorageCorruptionError);
      expect(await readdir(join(dir, 'nested'))).toEqual(['snap.json']);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('17. concurrent ingest calls run in sequence and keep every record and proposal', async () => {
    const todo = todoAdapter();
    const kernel = await Sluice.create({ providers: [todo], clock: () => T0 });
    const events: ActionRequestEvent[] = [];
    for (let i = 0; i < 5; i += 1) {
      events.push(requestEvent({ adapterId: 'local-todo', actionName: 'todo.complete', args: { id: 'todo-1' } }));
    }
    const results = await Promise.all(events.map((e) => kernel.ingest(e)));
    expect(results.every((r) => r.terminal === 'DEFERRED')).toBe(true);
    expect(results.slice(1).every((r) => r.code === 'PROPOSAL_ALREADY_PENDING')).toBe(true);
    expect(new Set(results.map((r) => r.proposalId)).size).toBe(1);
    expect(kernel.getPendingProposals(ALICE)).toHaveLength(1);
    const records = kernel.getRunRecords(ALICE);
    expect(records).toHaveLength(5);
    expect(records.map((r) => r.seq)).toEqual([1, 2, 3, 4, 5]);
  });

  it('18. read-only actions answer directly and skip permits and action budget', async () => {
    const todo = todoAdapter();
    const kernel = await Sluice.create({ providers: [todo], clock: () => T0, policy: { maxActionsPerDay: 1 } });
    const listOut = await kernel.ingestWithOutput(requestEvent({ adapterId: 'local-todo', actionName: 'todo.list', args: {} }));
    const listRes = listOut.record;
    expect(listRes.terminal).toBe('COMMIT');
    expect(listRes.code).toBe('EXECUTED');
    expect(listRes.permitId).toBeNull();
    expect(listRes.verification?.checked).toBe(false);
    expect(listOut.output?.items).toHaveLength(1);
    expect(Object.isFrozen(listOut.output)).toBe(true);
    expect('output' in listRes).toBe(false);
    expect(kernel.getPermits(ALICE)).toHaveLength(0);
    // The single permitted mutation still fits in the untouched daily budget.
    const rename = await kernel.ingest(requestEvent({ adapterId: 'local-todo', actionName: 'todo.rename', args: { id: 'todo-1', title: 'Still allowed' } }));
    expect(rename.terminal).toBe('COMMIT');
    expect(kernel.getPermits(ALICE)).toHaveLength(1);

    const missing = await kernel.ingest(requestEvent({ adapterId: 'local-todo', actionName: 'todo.rename', args: { id: 'does-not-exist', title: 'X' } }));
    expect(missing.terminal).toBe('BLOCKED');
    expect(missing.code).toBe('ENTITY_NOT_FOUND');
  });

  it('19. locked entity forces approval even for otherwise auto-approved action', async () => {
    const todo = todoAdapter([{ id: 'todo-locked', ownerId: ALICE.id, title: 'Protected', locked: true }]);
    const c = clock(T0);
    const kernel = await Sluice.create({ providers: [todo], clock: c.clock });
    const res = await kernel.ingest(requestEvent({ adapterId: 'local-todo', actionName: 'todo.rename', args: { id: 'todo-locked', title: 'Try rename' } }));
    expect(res.terminal).toBe('DEFERRED');
    expect(res.code).toBe('LOCKED_ENTITY');
    c.set(T1);
    expect(todo.get('todo-locked')?.title).toBe('Protected');
    const dec = await kernel.ingest(decisionEvent(res.proposalId!, { occurredAt: T1, expectedDigest: kernel.getPendingProposals(ALICE)[0]!.proposalDigest }));
    expect(dec.terminal).toBe('COMMIT');
    expect(dec.code).toBe('PROPOSAL_EXECUTED');
    expect(todo.get('todo-locked')?.title).toBe('Try rename');
  });

  it('20. system-raised proposals are confirmed by an owner whose grants cover the scope after an explicit delegation', async () => {
    const todo = todoAdapter();
    const c = clock(T0);
    const kernel = await Sluice.create({ providers: [todo], clock: c.clock });
    // Automation acts on Alice's entity only with an explicit, scoped, expiring delegation.
    const ungranted = await kernel.ingest(
      requestEvent({ adapterId: 'local-todo', actionName: 'todo.complete', args: { id: 'todo-1' }, principal: SYSTEM }),
    );
    expect(ungranted.terminal).toBe('BLOCKED');
    expect(ungranted.code).toBe('ENTITY_OWNER_MISMATCH');

    const grant = await kernel.ingest({
      kind: 'delegation.grant',
      eventId: nextEventId(),
      idempotencyKey: `idem_${counter}`,
      occurredAt: T0,
      source: 'test',
      principal: ALICE,
      toPrincipalId: SYSTEM.id,
      scopes: ['local:todo'],
      actions: ['local-todo.todo.complete'],
      expiresAt: '2026-01-10T10:00:00.000Z',
      reason: 'Scheduler may complete Alice todos today',
    });
    expect(grant.terminal).toBe('COMMIT');
    expect(grant.code).toBe('DELEGATION_GRANTED');
    expect(grant.delegationId).toBeTruthy();

    const sysProposal = await kernel.ingest(
      requestEvent({ adapterId: 'local-todo', actionName: 'todo.complete', args: { id: 'todo-1' }, principal: SYSTEM }),
    );
    expect(sysProposal.terminal).toBe('DEFERRED');
    expect(sysProposal.delegationId).toBe(grant.delegationId);
    const sysDigest = kernel.getPendingProposals(ALICE)[0]!.proposalDigest;
    expect(sysDigest).toHaveLength(64);
    // Automation confirms only through the owner of the target entity; Bob has no pending view of Alice's entity.
    expect(kernel.getPendingProposals(BOB)).toHaveLength(0);
    const self = await kernel.ingest(decisionEvent(sysProposal.proposalId!, { principal: SYSTEM }));
    expect(self.code).toBe('APPROVAL_UNAUTHORIZED');
    c.set(T1);
    const bob = await kernel.ingest(decisionEvent(sysProposal.proposalId!, { principal: BOB, occurredAt: T1, expectedDigest: sysDigest }));
    expect(bob.terminal).toBe('BLOCKED');
    expect(bob.code).toBe('APPROVAL_UNAUTHORIZED');
    const alice = await kernel.ingest(decisionEvent(sysProposal.proposalId!, { principal: ALICE, occurredAt: T1, expectedDigest: sysDigest }));
    expect(alice.terminal).toBe('COMMIT');
    expect(alice.code).toBe('PROPOSAL_EXECUTED');
    expect(alice.delegationId).toBe(grant.delegationId);
    expect(todo.get('todo-1')?.done).toBe(true);
    // Alice sees the delegation-attributed runs and permits; Bob sees none of them.
    expect(kernel.getRunRecords(ALICE).some((r) => r.delegationId === grant.delegationId)).toBe(true);
    expect(kernel.getPermits(ALICE).some((p) => p.principalId === SYSTEM.id)).toBe(true);
    // Bob's only record is his own blocked confirmation attempt; he sees no runs executed for Alice or by the delegate.
    const bobVisible = kernel.getRunRecords(BOB);
    expect(bobVisible.map((r) => r.principalId)).toEqual([BOB.id]);
    expect(kernel.getPermits(BOB)).toHaveLength(0);
  });

  it('21. policy evaluator outcomes are checked strictly and re-evaluated at approval', async () => {
    let outcome: string = 'allow';
    const todo = todoAdapter();
    const c = clock(T0);
    const kernel = await Sluice.create({
      providers: [todo],
      clock: c.clock,
      policyEvaluator: (ctx) => {
        if (ctx.manifest.actionName === 'todo.rename') {
          return { outcome: outcome as 'allow', code: 'CUSTOM', reason: 'Dynamic policy' };
        }
        return { outcome: 'require_approval', code: 'CUSTOM', reason: 'Deferred by policy' };
      },
    });
    // Read-only queries keep working; unknown outcomes resolve to BLOCKED with a run record.
    outcome = 'something-else';
    const unknown = await kernel.ingest(requestEvent({ adapterId: 'local-todo', actionName: 'todo.rename', args: { id: 'todo-1', title: 'No' } }));
    expect(unknown.terminal).toBe('BLOCKED');
    expect(unknown.code).toBe('POLICY_INVALID_DECISION');
    outcome = 'allow';
    const deferred = await kernel.ingest(requestEvent({ adapterId: 'local-todo', actionName: 'todo.complete', args: { id: 'todo-1' } }));
    expect(deferred.terminal).toBe('DEFERRED');
    expect(deferred.code).toBe('CUSTOM');
    const deferredDigest = kernel.getPendingProposals(ALICE)[0]!.proposalDigest;
    c.set(T1);
    const approved = await kernel.ingest(decisionEvent(deferred.proposalId!, { occurredAt: T1, expectedDigest: deferredDigest }));
    expect(approved.terminal).toBe('COMMIT');
    expect(todo.get('todo-1')?.done).toBe(true);
  });

  it('22. confirmation digest is required, well-formed, and verified before execution', async () => {
    const todo = todoAdapter();
    const kernel = await Sluice.create({ providers: [todo], clock: () => T1 });
    const deferred = await kernel.ingest(requestEvent({ adapterId: 'local-todo', actionName: 'todo.complete', args: { id: 'todo-1' }, occurredAt: T0 }));
    expect(deferred.terminal).toBe('DEFERRED');
    const missing = await kernel.ingest(decisionEvent(deferred.proposalId!, { occurredAt: T1 }));
    expect(missing.terminal).toBe('BLOCKED');
    expect(missing.code).toBe('MISSING_CONFIRMATION_DIGEST');
    const malformed = await kernel.ingest(decisionEvent(deferred.proposalId!, { occurredAt: T1, expectedDigest: 'not-hex' }));
    expect(malformed.code).toBe('INVALID_CONFIRMATION_DIGEST');
    const wrong = await kernel.ingest(decisionEvent(deferred.proposalId!, { occurredAt: T1, expectedDigest: 'f'.repeat(64) }));
    expect(wrong.code).toBe('DIGEST_MISMATCH');
    expect(todo.executeCount).toBe(0);
    expect(todo.get('todo-1')?.done).toBe(false);
    const ok = await kernel.ingest(decisionEvent(deferred.proposalId!, { occurredAt: T1, expectedDigest: kernel.getPendingProposals(ALICE)[0]!.proposalDigest }));
    expect(ok.terminal).toBe('COMMIT');
    expect(todo.get('todo-1')?.done).toBe(true);
  });

  it('23. malformed persisted proposal rows are rejected as storage corruption', async () => {
    const { mkdtemp, rm, writeFile } = await import('node:fs/promises');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');
    const dir = await mkdtemp(join(tmpdir(), 'sluice-test-'));
    try {
      const file = join(dir, 'bad.json');
      const base = {
        schemaVersion: 3,
        revision: 1,
        seq: 0,
        epochs: {},
        entities: {},
        proposals: [{ id: 'prop_1', args: {}, proposalDigest: 'short' }],
        permits: [],
        delegations: [],
        runs: [],
        idempotencyRecords: [],
        ledger: { dayKey: '2026-01-10', byPrincipal: {} },
      };
      await writeFile(file, JSON.stringify(base), 'utf8');
      await expect(new SingleFileJsonStore(file).load()).rejects.toBeInstanceOf(StorageCorruptionError);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('24. default ledger policy and frozen manifests expose immutable configuration', async () => {
    const todo = todoAdapter();
    const kernel = await Sluice.create({ providers: [todo], clock: () => T0 });
    const manifests = kernel.listManifests();
    expect(Object.isFrozen(manifests)).toBe(true);
    expect(Object.isFrozen(manifests[0])).toBe(true);
    expect(Object.isFrozen(manifests[0]?.allowedRoles)).toBe(true);
    const frozen = cloneFrozen({ items: [1, 2], nested: { value: 'ok' } });
    expect(Object.isFrozen(frozen.items)).toBe(true);
    expect(Object.isFrozen(frozen.nested)).toBe(true);
  });
});
