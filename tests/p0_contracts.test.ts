import { describe, expect, it } from 'vitest';
import {
  MemoryRunArchive,
  MemorySnapshotStore,
  StorageCorruptionError,
  Sluice,
  cloneFrozen,
  createEmptySnapshot,
  defaultPolicyEvaluator,
  recoverExecutingProposals,
  sha256Canonical,
  validateAndCloneArgs,
  validateSnapshot,
  verifyRunChain,
  type ActionManifest,
  type ActionRequestEvent,
  type ArchivedRunBatch,
  type CapabilityProvider,
  type DelegationGrantEvent,
  type DelegationRevokeEvent,
  type EntityRef,
  type EntitySnapshot,
  type KernelEvent,
  type ObservationEvent,
  type PolicyDecision,
  type PolicyEvaluator,
  type Principal,
  type ProposalDecisionEvent,
  type Proposal,
  type RunArchive,
  type SnapshotStore,
  type ActionExecutionContext,
} from '../src/index.js';
import { containExecutingError } from '../src/execution.js';
import { LocalTodoAdapter } from '../src/adapters/todo_adapter.js';

const ALICE: Principal = { id: 'alice', role: 'owner', scopes: ['local:todo'] };
const BOB: Principal = { id: 'bob', role: 'owner', scopes: ['local:todo'] };
const CAROL: Principal = { id: 'carol', role: 'collaborator', scopes: ['local:todo'] };
const OBSERVER: Principal = { id: 'viewer', role: 'observer', scopes: ['local:todo'] };
const SENSOR: Principal = { id: 'sensor-1', role: 'system', scopes: ['local:todo'] };
const AGENT: Principal = { id: 'agent-1', role: 'system', scopes: ['local:todo'] };

const T0 = '2026-01-10T09:00:00.000Z';
const T1 = '2026-01-10T09:05:00.000Z';
const T2 = '2026-01-10T10:00:00.000Z';
const T3 = '2026-01-10T11:00:00.000Z';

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
  return `evt_p${counter}`;
}

function requestEvent(
  overrides: Partial<ActionRequestEvent> & Pick<ActionRequestEvent, 'adapterId' | 'actionName' | 'args'>,
): ActionRequestEvent {
  return {
    kind: 'action.request',
    eventId: nextEventId(),
    idempotencyKey: `idem_p${counter}`,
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
    idempotencyKey: `idem_p${counter}`,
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
    idempotencyKey: `idem_p${counter}`,
    occurredAt: T0,
    source: 'test-sensor',
    principal: SENSOR,
    ref: { adapterId: 'local-todo', entityType: 'todo', entityId: 'todo-1' },
    observedVersion: 2,
    ownerId: ALICE.id,
    scope: 'local:todo',
    data: { id: 'todo-1', title: 'Synced', done: false },
    evidenceId: 'evid-1',
    ...overrides,
  };
}

function grantEvent(overrides: Partial<DelegationGrantEvent> = {}): DelegationGrantEvent {
  return {
    kind: 'delegation.grant',
    eventId: nextEventId(),
    idempotencyKey: `idem_p${counter}`,
    occurredAt: T0,
    source: 'test',
    principal: ALICE,
    toPrincipalId: AGENT.id,
    scopes: ['local:todo'],
    actions: ['local-todo.todo.complete', 'local-todo.todo.rename', 'local-todo.todo.list'],
    expiresAt: T2,
    reason: 'Delegated work for Alice',
    ...overrides,
  };
}

function revokeEvent(overrides: Partial<DelegationRevokeEvent> & Pick<DelegationRevokeEvent, 'delegationId'>): DelegationRevokeEvent {
  return {
    kind: 'delegation.revoke',
    eventId: nextEventId(),
    idempotencyKey: `idem_p${counter}`,
    occurredAt: T1,
    source: 'test',
    principal: ALICE,
    ...overrides,
  };
}

function clock(start: string): { clock: () => string; set: (next: string) => void } {
  let now = start;
  return { clock: () => now, set: (next: string) => (now = next) };
}

/** Store wrapper that fails selected saves and counts committed revisions. */
class CountingStore implements SnapshotStore {
  readonly inner = new MemorySnapshotStore();
  saves = 0;
  failAt = new Set<number>();

  load() {
    return this.inner.load();
  }

  async save(snapshot: Parameters<SnapshotStore['save']>[0]): Promise<void> {
    this.saves += 1;
    if (this.failAt.has(this.saves)) throw new Error('simulated outage');
    await this.inner.save(snapshot);
  }
}

/** Generic fixture adapter with one entity and a capture log for execution contexts. */
class FixtureAdapter implements CapabilityProvider {
  readonly adapterId = 'fixture';
  readonly contexts: ActionExecutionContext[] = [];
  entity: EntitySnapshot | null;
  readonly manifests: ActionManifest[];

  constructor(entity: EntitySnapshot | null, manifests: ActionManifest[]) {
    this.entity = entity;
    this.manifests = manifests;
  }

  listManifests(): readonly ActionManifest[] {
    return this.manifests;
  }

  readEntity(ref: EntityRef): EntitySnapshot | null {
    if (!this.entity || this.entity.ref.entityId !== ref.entityId) return null;
    return structuredClone(this.entity);
  }

  execute(name: string, args: Readonly<Record<string, unknown>>, ctx: ActionExecutionContext) {
    this.contexts.push(ctx);
    if (name === 'thing.create') {
      this.entity = {
        ref: { adapterId: this.adapterId, entityType: 'thing', entityId: String(args.id) },
        version: 1,
        ownerId: typeof args.ownerId === 'string' ? args.ownerId : ctx.principal.id,
        scope: 'local:thing',
        data: { id: String(args.id), label: String(args.label), state: 'new' },
        observedAt: ctx.now,
      };
      return { ok: true, affectedRef: this.entity.ref, afterVersion: 1 };
    }
    if (name === 'thing.rename') {
      if (!this.entity) return { ok: false, errorCode: 'UNKNOWN_ACTION', errorMessage: name };
      this.entity = { ...this.entity, version: this.entity.version + 1, data: { ...this.entity.data, label: String(args.label) } };
      return { ok: true, affectedRef: this.entity.ref, afterVersion: this.entity.version };
    }
    if (name === 'thing.remove') {
      this.entity = null;
      return { ok: true, affectedRef: { adapterId: this.adapterId, entityType: 'thing', entityId: String(args.id) }, afterVersion: null };
    }
    if (name === 'thing.show') {
      return { ok: true, data: cloneFrozen({ id: args.id, label: this.entity?.data.label ?? null }) };
    }
    return { ok: false, errorCode: 'UNKNOWN_ACTION', errorMessage: name };
  }
}

const THING_MANIFESTS: ActionManifest[] = [
  {
    adapterId: 'fixture',
    actionName: 'thing.show',
    version: '1.0.0',
    description: 'Read one thing',
    readOnly: true,
    reversibility: 'reversible',
    impact: 'low',
    idempotent: true,
    defaultScope: 'local:thing',
    targetEntity: { entityType: 'thing', idParam: 'id' },
    params: { id: { type: 'string', minLength: 1, maxLength: 32 } },
    allowedRoles: ['owner', 'collaborator', 'observer', 'system'],
    requiresApproval: false,
  },
  {
    adapterId: 'fixture',
    actionName: 'thing.create',
    version: '1.0.0',
    description: 'Create a thing',
    readOnly: false,
    reversibility: 'reversible',
    impact: 'low',
    idempotent: false,
    defaultScope: 'local:thing',
    targetEntity: { entityType: 'thing', idParam: 'id', mode: 'create' },
    params: {
      id: { type: 'string', minLength: 1, maxLength: 32 },
      label: { type: 'string', minLength: 1, maxLength: 64 },
      ownerId: { type: 'string', optional: true, minLength: 1, maxLength: 32 },
      tags: { type: 'array', optional: true, maxItems: 3, items: { type: 'string', minLength: 1, maxLength: 16 } },
      meta: { type: 'object', optional: true, maxProperties: 2, fields: { note: { type: 'string', optional: true } } },
    },
    allowedRoles: ['owner', 'collaborator', 'system'],
    requiresApproval: false,
    verifyMode: 'present',
  },
  {
    adapterId: 'fixture',
    actionName: 'thing.rename',
    version: '1.0.0',
    description: 'Rename a thing',
    readOnly: false,
    reversibility: 'reversible',
    impact: 'low',
    idempotent: false,
    defaultScope: 'local:thing',
    targetEntity: { entityType: 'thing', idParam: 'id' },
    params: { id: { type: 'string', minLength: 1, maxLength: 32 }, label: { type: 'string', minLength: 1, maxLength: 64 } },
    allowedRoles: ['owner', 'collaborator', 'system'],
    requiresApproval: false,
    verifyMode: 'present',
  },
  {
    adapterId: 'fixture',
    actionName: 'thing.remove',
    version: '1.0.0',
    description: 'Remove a thing after confirmation',
    readOnly: false,
    reversibility: 'irreversible',
    impact: 'high',
    idempotent: false,
    defaultScope: 'local:thing',
    targetEntity: { entityType: 'thing', idParam: 'id' },
    params: { id: { type: 'string', minLength: 1, maxLength: 32 } },
    allowedRoles: ['owner', 'system'],
    requiresApproval: true,
    verifyMode: 'absent',
  },
];

function thingEntity(ownerId = ALICE.id, label = 'Original'): EntitySnapshot {
  return {
    ref: { adapterId: 'fixture', entityType: 'thing', entityId: 'thing-1' },
    version: 1,
    ownerId,
    scope: 'local:thing',
    data: { id: 'thing-1', label, state: 'open' },
    observedAt: T0,
  };
}

const ALICE_LOCAL: Principal = { ...ALICE, scopes: ['local:todo', 'local:thing'] };
const BOB_LOCAL: Principal = { ...BOB, scopes: ['local:todo', 'local:thing'] };
const CAROL_LOCAL: Principal = { ...CAROL, scopes: ['local:todo', 'local:thing'] };
const OBSERVER_LOCAL: Principal = { ...OBSERVER, scopes: ['local:todo', 'local:thing'] };
const AGENT_LOCAL: Principal = { ...AGENT, scopes: ['local:todo', 'local:thing'] };

/** Thing manifests with creation gated on explicit confirmation. */
const REVIEWED_THING_MANIFESTS: ActionManifest[] = THING_MANIFESTS.map((m) =>
  m.actionName === 'thing.create' ? { ...m, requiresApproval: true } : m,
);

function withAdapter(manifest: ActionManifest, id = 'm'): CapabilityProvider {
  const manifests = manifest.adapterId === 'fixture' ? [{ ...THING_MANIFESTS[0]!, adapterId: id, actionName: 'probe.noop' }, manifest] : [manifest];
  return { adapterId: id, listManifests: () => manifests, readEntity: () => null, execute: () => ({ ok: true }) };
}

function probeManifest(adapterId: string, patch: Record<string, unknown>): ActionManifest {
  return {
    adapterId,
    actionName: 'probe.run',
    version: '1.0.0',
    description: 'Probe action',
    readOnly: true,
    reversibility: 'reversible',
    impact: 'low',
    idempotent: true,
    defaultScope: 'local:probe',
    params: { id: { type: 'string' } },
    allowedRoles: ['owner'],
    requiresApproval: false,
    ...patch,
  } as ActionManifest;
}

function expectRedacted(proposal: Proposal | undefined): void {
  expect(proposal?.redacted).toBe(true);
  expect(proposal?.args).toEqual({});
  expect(proposal?.beforeSnapshot).toBeNull();
}

function expectActive(proposal: Proposal | undefined): void {
  expect(proposal?.redacted).toBe(false);
  expect(Object.keys(proposal?.args ?? {}).length).toBeGreaterThan(0);
}

describe('P0 action manifest, parameter and creation contracts', () => {
  it('validates optional, scalar-array and shallow-object parameters inside manifest arguments', () => {
    const adapter = new FixtureAdapter(null, THING_MANIFESTS);
    const manifest = adapter.listManifests().find((m) => m.actionName === 'thing.create')!;
    const minimal = validateAndCloneArgs(manifest, { id: 'thing-2', label: 'Minimal' });
    expect(minimal).toEqual({ id: 'thing-2', label: 'Minimal' });
    const full = validateAndCloneArgs(manifest, {
      id: 'thing-2',
      label: 'Full',
      tags: ['a', 'b'],
      meta: { note: 'n' },
    });
    expect(full.tags).toEqual(['a', 'b']);
    expect(full.meta).toEqual({ note: 'n' });
    const codeOf = (args: unknown): string | null => {
      try {
        validateAndCloneArgs(manifest, args);
        return null;
      } catch (err) {
        return (err as { code?: string }).code ?? 'UNKNOWN';
      }
    };
    expect(codeOf({ id: 'thing-2' })).toBe('MISSING_ARG');
    expect(codeOf({ id: 'thing-2', label: 'X', extra: 1 })).toBe('UNEXPECTED_ARG');
    expect(codeOf({ id: 'thing-2', label: 'X', tags: 'not-array' })).toBe('INVALID_ARG_TYPE');
    expect(codeOf({ id: 'thing-2', label: 'X', tags: ['a', 'b', 'c', 'd'] })).toBe('ARG_OUT_OF_RANGE');
    expect(codeOf({ id: 'thing-2', label: 'X', tags: [1] })).toBe('INVALID_ARG_TYPE');
    expect(codeOf({ id: 'thing-2', label: 'X', meta: { note: 1 } })).toBe('INVALID_ARG_TYPE');
    expect(codeOf({ id: 'thing-2', label: 'X', meta: { note: 'n', other: 'x' } })).toBe('UNEXPECTED_ARG');
    expect(codeOf({ id: 'thing-2', label: 'X', meta: { note: 'n', other1: 'a', other2: 'b' } })).toBe('ARG_OUT_OF_RANGE');
    expect(codeOf({ id: 'thing-2', label: 'X', meta: null })).toBe('INVALID_ARG_TYPE');
    expect(codeOf({ id: 'thing-2', label: 'X', meta: [] })).toBe('INVALID_ARG_TYPE');
    expect(codeOf({ id: 'thing-2', label: 'X', meta: JSON.parse('{"note":"n","__proto__":"bad"}') })).toBe('RESERVED_ARG_KEY');
    expect(codeOf({ id: 'thing-2', label: 'X', meta: {} })).toBeNull();
  });

  it('rejects malformed manifest declarations at registration time', async () => {
    const reservedField = JSON.parse('{"__proto__":{"type":"string"}}') as Record<string, unknown>;
    const reservedParam = JSON.parse('{"__proto__":{"type":"string"}}') as Record<string, unknown>;
    const cases: Array<Record<string, unknown>> = [
      { params: { id: { type: 'string' }, ids: { type: 'array', maxItems: 65, items: { type: 'string' } } } },
      { params: { id: { type: 'string' }, ids: { type: 'array', maxItems: 2, items: { type: 'object', maxProperties: 1, fields: {} } } } },
      { params: { id: { type: 'string' }, ids: { type: 'array', maxItems: 2, items: { type: 'array', maxItems: 2, items: { type: 'string' } } } } },
      { params: { id: { type: 'string' }, obj: { type: 'object', maxProperties: 33, fields: { note: { type: 'string' } } } } },
      { params: { id: { type: 'string' }, obj: { type: 'object', maxProperties: 2, fields: { note: { type: 'array', maxItems: 1, items: { type: 'string' } } } } } },
      { params: { id: { type: 'string' }, obj: { type: 'object', maxProperties: 2, fields: reservedField } } },
      { params: { id: { type: 'string' }, ids: { type: 'array', optional: 'yes', maxItems: 2, items: { type: 'string' } } } },
      { readOnly: false, targetEntity: { entityType: 'thing', idParam: 'id', mode: 'create' }, verifyMode: 'absent' },
      { readOnly: false, targetEntity: { entityType: 'thing', idParam: 'id', mode: 'upsert' }, verifyMode: 'present' },
      { readOnly: false, targetEntity: { entityType: 'thing', idParam: 'id', mode: 'existing' } },
      { readOnly: false, verifyMode: 'present' },
      { readOnly: false, targetEntity: { entityType: 'thing', idParam: 'id' }, verifyMode: 'present', params: { id: { type: 'integer' } } },
      { readOnly: false, targetEntity: { entityType: 'thing', idParam: 'missing' }, verifyMode: 'present', params: { id: { type: 'string' } } },
      { params: reservedParam },
    ];
    let n = 0;
    for (const patch of cases) {
      n += 1;
      const adapterId = `bad${n}`;
      const adapter = withAdapter(probeManifest(adapterId, { ...patch, adapterId }), adapterId);
      await expect(Sluice.create({ providers: [adapter] }), `case ${n}`).rejects.toThrow();
    }
    const good = withAdapter(probeManifest('good', {}), 'good');
    await expect(Sluice.create({ providers: [good] })).resolves.toBeDefined();
  });

  it('creates entities through direct and confirmed paths and verifies presence and ownership', async () => {
    const adapter = new FixtureAdapter(null, THING_MANIFESTS);
    const c = clock(T0);
    const kernel = await Sluice.create({ providers: [adapter], clock: c.clock });

    const created = await kernel.ingest(
      requestEvent({ adapterId: 'fixture', actionName: 'thing.create', args: { id: 'thing-1', label: 'New' }, principal: ALICE_LOCAL }),
    );
    expect(created.terminal).toBe('COMMIT');
    expect(created.code).toBe('EXECUTED');
    expect(created.beforeVersion).toBeNull();
    expect(created.afterVersion).toBe(1);
    expect(created.verification?.ok).toBe(true);
    expect(adapter.entity?.ownerId).toBe(ALICE.id);

    const duplicate = await kernel.ingest(
      requestEvent({ adapterId: 'fixture', actionName: 'thing.create', args: { id: 'thing-1', label: 'Again' }, principal: ALICE_LOCAL }),
    );
    expect(duplicate.terminal).toBe('BLOCKED');
    expect(duplicate.code).toBe('ENTITY_ALREADY_EXISTS');

    // Confirmed creation through the approval path: a collaborator's request is reviewed by an owner.
    const adapter2 = new FixtureAdapter(null, REVIEWED_THING_MANIFESTS);
    const kernel2 = await Sluice.create({ providers: [adapter2], clock: c.clock });
    const deferred = await kernel2.ingest(
      requestEvent({ adapterId: 'fixture', actionName: 'thing.create', args: { id: 'thing-1', label: 'Approved' }, principal: CAROL_LOCAL }),
    );
    expect(deferred.terminal).toBe('DEFERRED');
    const pending = kernel2.getPendingProposals(ALICE_LOCAL);
    expect(pending).toHaveLength(1);
    expect(pending[0]?.beforeSnapshot).toBeNull();
    expect(pending[0]?.expectedEntityVersion).toBeNull();
    expectActive(pending[0]);
    c.set(T1);
    const approved = await kernel2.ingest(
      decisionEvent(deferred.proposalId!, { principal: ALICE_LOCAL, occurredAt: T1, expectedDigest: pending[0]!.proposalDigest }),
    );
    expect(approved.terminal).toBe('COMMIT');
    expect(approved.code).toBe('PROPOSAL_EXECUTED');
    expect(adapter2.entity?.ownerId).toBe(CAROL.id);
    expect(adapter2.entity?.data.label).toBe('Approved');
    expect(adapter2.contexts.at(-1)?.principal.id).toBe(CAROL.id);
  });

  it('confirmation of a creation fails when the entity appears before approval or owner verification differs', async () => {
    const adapter = new FixtureAdapter(null, REVIEWED_THING_MANIFESTS);
    const kernel = await Sluice.create({ providers: [adapter], clock: () => T1 });
    const deferred = await kernel.ingest(
      requestEvent({ adapterId: 'fixture', actionName: 'thing.create', args: { id: 'thing-1', label: 'Raced' }, principal: ALICE_LOCAL }),
    );
    expect(deferred.terminal).toBe('DEFERRED');
    const pendingBefore = kernel.getPendingProposals(ALICE_LOCAL);
    const digest = pendingBefore[0]!.proposalDigest;
    expectActive(pendingBefore[0]);
    adapter.entity = thingEntity(ALICE.id, 'Made outside');
    const raced = await kernel.ingest(decisionEvent(deferred.proposalId!, { principal: ALICE_LOCAL, expectedDigest: digest }));
    expect(raced.terminal).toBe('BLOCKED');
    expect(raced.code).toBe('ENTITY_ALREADY_EXISTS');
    expect(kernel.getPendingProposals(ALICE_LOCAL)).toHaveLength(0);
    // The raced creation left the pending list as superseded; the raced entity stays untouched.
    expect(kernel.getSnapshot(ALICE_LOCAL)).toEqual([]);
    expect(adapter.entity?.data.label).toBe('Made outside');
    expect(adapter.contexts).toHaveLength(0);

    // An adapter that reports a different owner on creation fails the owner verification.
    const rogue = new FixtureAdapter(null, THING_MANIFESTS);
    const kernel2 = await Sluice.create({ providers: [rogue], clock: () => T0 });
    const spoof = await kernel2.ingest(
      requestEvent({ adapterId: 'fixture', actionName: 'thing.create', args: { id: 'thing-1', label: 'Spoof', ownerId: BOB.id }, principal: ALICE_LOCAL }),
    );
    expect(spoof.terminal).toBe('HANDOVER');
    expect(spoof.code).toBe('VERIFICATION_FAILED');
    expect(spoof.verification?.ok).toBe(false);
  });

  it('blocks direct actions when the live entity scope differs from the manifest scope', async () => {
    const adapter = new FixtureAdapter({ ...thingEntity(ALICE.id, 'Other scope'), scope: 'local:other' }, THING_MANIFESTS);
    const kernel = await Sluice.create({ providers: [adapter], clock: () => T0 });
    const dualOwner: Principal = { id: ALICE.id, role: 'owner', scopes: ['local:thing', 'local:other'] };
    const denied = await kernel.ingest(
      requestEvent({ adapterId: 'fixture', actionName: 'thing.rename', args: { id: 'thing-1', label: 'Denied' }, principal: dualOwner }),
    );
    expect(denied.terminal).toBe('BLOCKED');
    expect(denied.code).toBe('SCOPE_DENIED');
    expect(adapter.entity?.data.label).toBe('Other scope');
    expect(adapter.contexts).toHaveLength(0);

    const agentDual: Principal = { id: 'agent-dual', role: 'system', scopes: ['local:thing', 'local:other'] };
    const grant = await kernel.ingest(
      grantEvent({ principal: ALICE_LOCAL, scopes: ['local:thing'], actions: ['fixture.thing.rename'], toPrincipalId: 'agent-dual' }),
    );
    expect(grant.terminal).toBe('COMMIT');
    const delegated = await kernel.ingest(
      requestEvent({ adapterId: 'fixture', actionName: 'thing.rename', args: { id: 'thing-1', label: 'Delegated' }, principal: agentDual }),
    );
    expect(delegated.terminal).toBe('BLOCKED');
    expect(delegated.code).toBe('SCOPE_DENIED');
    expect(delegated.delegationId ?? null).toBeNull();
    expect(adapter.entity?.data.label).toBe('Other scope');
    expect(adapter.contexts).toHaveLength(0);
  });
});

describe('P0 delegation contracts for sensors and agents', () => {
  it('grants only within owner scope, with future expiry and well-formed actions', async () => {
    const kernel = await Sluice.create({ clock: () => T0 });
    const denied = await kernel.ingest(grantEvent({ principal: CAROL }));
    expect(denied.terminal).toBe('BLOCKED');
    expect(denied.code).toBe('ROLE_DENIED');
    const self = await kernel.ingest(grantEvent({ toPrincipalId: ALICE.id }));
    expect(self.code).toBe('INVALID_DELEGATION');
    const overreach = await kernel.ingest(grantEvent({ scopes: ['local:calendar'] }));
    expect(overreach.code).toBe('SCOPE_DENIED');
    const past = await kernel.ingest(grantEvent({ expiresAt: T0 }));
    expect(past.code).toBe('INVALID_DELEGATION');
    const emptyActions = await kernel.ingest(grantEvent({ actions: [] }));
    expect(emptyActions.code).toBe('INVALID_DELEGATION');
    const badAction = await kernel.ingest(grantEvent({ actions: ['not a safe action!'] }));
    expect(badAction.code).toBe('INVALID_DELEGATION');
    const badScope = await kernel.ingest(grantEvent({ scopes: ['local todo'] }));
    expect(badScope.code).toBe('INVALID_DELEGATION');
    const blankReason = await kernel.ingest(grantEvent({ reason: '   ' }));
    expect(blankReason.code).toBe('INVALID_DELEGATION');

    const ok = await kernel.ingest(grantEvent());
    expect(ok.terminal).toBe('COMMIT');
    expect(ok.code).toBe('DELEGATION_GRANTED');
    expect(ok.delegationId).toMatch(/^dlg_/);
    expect(ok.scope).toBe('local:todo');

    // Namespace and root grants are bounded by what the owner holds.
    const wildcardOwner: Principal = { id: 'wild', role: 'owner', scopes: ['local:*'] };
    const up = await kernel.ingest(grantEvent({ principal: wildcardOwner, scopes: ['local:todo'] }));
    expect(up.terminal).toBe('COMMIT');
    const down = await kernel.ingest(grantEvent({ principal: wildcardOwner, scopes: ['other:*'] }));
    expect(down.code).toBe('SCOPE_DENIED');
    const rootOwner: Principal = { id: 'root', role: 'owner', scopes: ['*'] };
    const rootGrant = await kernel.ingest(grantEvent({ principal: rootOwner, scopes: ['*'], toPrincipalId: 'agent-root' }));
    expect(rootGrant.terminal).toBe('COMMIT');
    expect(rootGrant.scope).toBe('global');
    const nsGrant = await kernel.ingest(grantEvent({ principal: wildcardOwner, scopes: ['local:*'], toPrincipalId: 'agent-ns' }));
    expect(nsGrant.scope).toBe('local:delegation');
  });

  it('bounds wildcard delegations to the owner wildcard grants', async () => {
    const kernel = await Sluice.create({ clock: () => T0 });
    const exactOwner: Principal = { id: 'exact-owner', role: 'owner', scopes: ['local'] };
    const exactWildcard = await kernel.ingest(
      grantEvent({ principal: exactOwner, scopes: ['local:*'], toPrincipalId: 'agent-wild' }),
    );
    expect(exactWildcard.terminal).toBe('BLOCKED');
    expect(exactWildcard.code).toBe('SCOPE_DENIED');
    const segmentOwner: Principal = { id: 'segment-owner', role: 'owner', scopes: ['local:todo'] };
    const nestedWildcard = await kernel.ingest(
      grantEvent({ principal: segmentOwner, scopes: ['local:todo:*'], toPrincipalId: 'agent-nested' }),
    );
    expect(nestedWildcard.terminal).toBe('BLOCKED');
    expect(nestedWildcard.code).toBe('SCOPE_DENIED');
    const wildcardOwner: Principal = { id: 'wild', role: 'owner', scopes: ['local:*'] };
    const allowed = await kernel.ingest(
      grantEvent({ principal: wildcardOwner, scopes: ['local:*'], toPrincipalId: 'agent-all' }),
    );
    expect(allowed.terminal).toBe('COMMIT');
    const exactAllowed = await kernel.ingest(
      grantEvent({ principal: exactOwner, scopes: ['local'], toPrincipalId: 'agent-exact' }),
    );
    expect(exactAllowed.terminal).toBe('COMMIT');
  });

  it('revokes only from the granting owner and reports repeated revocation quietly', async () => {
    const kernel = await Sluice.create({ clock: () => T0 });
    const unknown = await kernel.ingest(revokeEvent({ delegationId: 'dlg_missing' }));
    expect(unknown.code).toBe('DELEGATION_NOT_FOUND');
    const grant = await kernel.ingest(grantEvent({ principal: BOB }));
    const stranger = await kernel.ingest(revokeEvent({ delegationId: grant.delegationId!, principal: ALICE }));
    expect(stranger.code).toBe('APPROVAL_UNAUTHORIZED');
    const bot = await kernel.ingest(revokeEvent({ delegationId: grant.delegationId!, principal: AGENT }));
    expect(bot.code).toBe('APPROVAL_UNAUTHORIZED');
    const revoked = await kernel.ingest(revokeEvent({ delegationId: grant.delegationId!, principal: BOB, note: 'Done for today' }));
    expect(revoked.terminal).toBe('COMMIT');
    expect(revoked.code).toBe('DELEGATION_REVOKED');
    expect(revoked.scope).toBe('local:todo');
    const again = await kernel.ingest(revokeEvent({ delegationId: grant.delegationId!, principal: BOB }));
    expect(again.terminal).toBe('SILENT');
    expect(again.code).toBe('DELEGATION_ALREADY_REVOKED');
  });

  it('delegated agents run direct and approved actions on owner entities, attributed to the delegation', async () => {
    const adapter = new FixtureAdapter(thingEntity(), THING_MANIFESTS);
    const c = clock(T0);
    const kernel = await Sluice.create({ providers: [adapter], clock: c.clock });
    const ungranted = await kernel.ingest(
      requestEvent({ adapterId: 'fixture', actionName: 'thing.rename', args: { id: 'thing-1', label: 'No grant' }, principal: AGENT_LOCAL }),
    );
    expect(ungranted.terminal).toBe('BLOCKED');
    expect(ungranted.code).toBe('ENTITY_OWNER_MISMATCH');

    const grant = await kernel.ingest(
      grantEvent({ principal: ALICE_LOCAL, actions: ['fixture.thing.rename', 'fixture.thing.remove'], scopes: ['local:thing'], expiresAt: T2 }),
    );
    expect(grant.terminal).toBe('COMMIT');
    const renamed = await kernel.ingest(
      requestEvent({ adapterId: 'fixture', actionName: 'thing.rename', args: { id: 'thing-1', label: 'Delegated' }, principal: AGENT_LOCAL }),
    );
    expect(renamed.terminal).toBe('COMMIT');
    expect(renamed.delegationId).toBe(grant.delegationId);
    expect(adapter.entity?.data.label).toBe('Delegated');
    expect(adapter.contexts.at(-1)?.delegationId).toBe(grant.delegationId);

    // Approved delegated action: proposal carries the delegation, confirmation by Alice continues it.
    const deferred = await kernel.ingest(
      requestEvent({ adapterId: 'fixture', actionName: 'thing.remove', args: { id: 'thing-1' }, principal: AGENT_LOCAL }),
    );
    expect(deferred.terminal).toBe('DEFERRED');
    expect(deferred.delegationId).toBe(grant.delegationId);
    const digest = kernel.getPendingProposals(ALICE_LOCAL)[0]!.proposalDigest;
    c.set(T1);
    const confirmed = await kernel.ingest(
      decisionEvent(deferred.proposalId!, { principal: ALICE_LOCAL, occurredAt: T1, expectedDigest: digest }),
    );
    expect(confirmed.terminal).toBe('COMMIT');
    expect(confirmed.code).toBe('PROPOSAL_EXECUTED');
    expect(confirmed.delegationId).toBe(grant.delegationId);
    expect(adapter.contexts.at(-1)?.delegationId).toBe(grant.delegationId);
    expect(adapter.entity).toBeNull();

    // Owner sees the grant and every delegated run; another owner and an observer do not.
    for (const run of [renamed, deferred, confirmed]) {
      expect(run.delegationId).toBe(grant.delegationId);
      expect(kernel.getRunRecords(ALICE_LOCAL).some((r) => r.runId === run.runId)).toBe(true);
    }
    expect(kernel.getRunRecords(BOB_LOCAL).filter((r) => r.delegationId === grant.delegationId)).toHaveLength(0);
    expect(kernel.getRunRecords(OBSERVER).filter((r) => r.delegationId === grant.delegationId)).toHaveLength(0);
  });

  it('delegated authority stops at expiry, revocation, and action-name or scope mismatch', async () => {
    const todo = todoAdapter();
    const c = clock(T0);
    const kernel = await Sluice.create({ providers: [todo], clock: c.clock });
    const completeOnly = await kernel.ingest(grantEvent({ actions: ['local-todo.todo.complete'], expiresAt: T2 }));
    const rename = () =>
      kernel.ingest(requestEvent({ adapterId: 'local-todo', actionName: 'todo.rename', args: { id: 'todo-1', title: 'Agent edit' }, principal: AGENT }));
    const wrongAction = await rename();
    expect(wrongAction.code).toBe('ENTITY_OWNER_MISMATCH');

    const wrongScope = await kernel.ingest(grantEvent({ scopes: ['other:scope'], actions: ['local-todo.todo.complete'], expiresAt: T2, toPrincipalId: 'agent-2' }));
    expect(wrongScope.code).toBe('SCOPE_DENIED');

    const granted = await kernel.ingest(
      grantEvent({ actions: ['local-todo.todo.complete', 'local-todo.todo.rename'], expiresAt: T2 }),
    );
    const ok = await rename();
    expect(ok.terminal).toBe('COMMIT');
    expect(ok.delegationId).toBe(granted.delegationId);

    const revoked = await kernel.ingest(revokeEvent({ delegationId: granted.delegationId!, occurredAt: T1 }));
    expect(revoked.terminal).toBe('COMMIT');
    const afterRevoke = await kernel.ingest(
      requestEvent({ adapterId: 'local-todo', actionName: 'todo.rename', args: { id: 'todo-1', title: 'After revoke' }, principal: AGENT }),
    );
    expect(afterRevoke.code).toBe('ENTITY_OWNER_MISMATCH');

    // The older complete-only delegation still expires on time.
    c.set(T2);
    const expired = await kernel.ingest(
      requestEvent({ adapterId: 'local-todo', actionName: 'todo.complete', args: { id: 'todo-1' }, principal: AGENT }),
    );
    expect(expired.code).toBe('ENTITY_OWNER_MISMATCH');
    expect(completeOnly.terminal).toBe('COMMIT');
    expect(todo.get('todo-1')?.title).toBe('Agent edit');
  });

  it('delegated sensors record observations on behalf of the owner and need notify authority for proactive delivery', async () => {
    const c = clock(T0);
    const kernel = await Sluice.create({ providers: [todoAdapter()], clock: c.clock, policy: { maxProactiveNotificationsPerDay: 1 } });
    const ungranted = await kernel.ingest(observationEvent());
    expect(ungranted.terminal).toBe('BLOCKED');
    expect(ungranted.code).toBe('ENTITY_OWNER_MISMATCH');
    const observer = await kernel.ingest(observationEvent({ principal: OBSERVER }));
    expect(observer.code).toBe('ROLE_DENIED');

    const sensorGrant = await kernel.ingest(grantEvent({ toPrincipalId: SENSOR.id, actions: ['observation'] }));
    expect(sensorGrant.terminal).toBe('COMMIT');
    expect(sensorGrant.scope).toBe('local:todo');
    const silent = await kernel.ingest(observationEvent());
    expect(silent.code).toBe('ENTITY_OWNER_MISMATCH');
    const wrongOwner = await kernel.ingest(observationEvent({ onBehalfOf: BOB.id }));
    expect(wrongOwner.code).toBe('ENTITY_OWNER_MISMATCH');
    const recorded = await kernel.ingest(observationEvent({ onBehalfOf: ALICE.id, observedVersion: 2, evidenceId: 'evid-1' }));
    expect(recorded.terminal).toBe('COMMIT');
    expect(recorded.code).toBe('OBSERVATION_RECORDED');
    expect(recorded.delegationId).toBe(sensorGrant.delegationId);
    const notifyWithoutGrant = await kernel.ingest(
      observationEvent({ onBehalfOf: ALICE.id, observedVersion: 3, evidenceId: 'evid-2', data: { id: 'todo-1', title: 'Next', done: false }, proactiveNotify: true, reportKey: 'r1' }),
    );
    expect(notifyWithoutGrant.terminal).toBe('BLOCKED');
    expect(notifyWithoutGrant.code).toBe('ENTITY_OWNER_MISMATCH');

    const notifyGrant = await kernel.ingest(grantEvent({ toPrincipalId: SENSOR.id, actions: ['observation.notify'] }));
    expect(notifyGrant.terminal).toBe('COMMIT');
    const notified = await kernel.ingest(
      observationEvent({ onBehalfOf: ALICE.id, observedVersion: 3, evidenceId: 'evid-2', data: { id: 'todo-1', title: 'Next', done: false }, proactiveNotify: true, reportKey: 'r1' }),
    );
    expect(notified.terminal).toBe('COMMIT');
    expect(notified.code).toBe('OBSERVATION_NOTIFIED');
    expect(notified.delegationId).toBe(notifyGrant.delegationId);
    expect(kernel.getRunRecords(ALICE).some((r) => r.delegationId === notifyGrant.delegationId)).toBe(true);
    // The notification budget was charged to the owner Alice: her next proactive report hits the daily cap.
    const capped = await kernel.ingest(
      observationEvent({ principal: ALICE, observedVersion: 4, evidenceId: 'evid-3', data: { id: 'todo-1', title: 'Final', done: false }, proactiveNotify: true, reportKey: 'r2' }),
    );
    expect(capped.terminal).toBe('SILENT');
    expect(capped.code).toBe('INTERRUPTION_BUDGET_EXHAUSTED');

    // A direct owner report above is independent of the sensor's delegations; advancing past T2 expires both grants.
    c.set(T2);
    const expired = await kernel.ingest(
      observationEvent({ onBehalfOf: ALICE.id, observedVersion: 5, evidenceId: 'evid-4', data: { id: 'todo-1', title: 'Late', done: false } }),
    );
    expect(expired.code).toBe('ENTITY_OWNER_MISMATCH');
  });

  it('delegation events and onBehalfOf pass strict envelope validation and fingerprinting', async () => {
    const kernel = await Sluice.create({ clock: () => T0 });
    await expect(kernel.ingest({ ...grantEvent(), toPrincipalId: 5 } as unknown as KernelEvent)).rejects.toThrow();
    await expect(kernel.ingest({ ...grantEvent(), scopes: 'local:todo' } as unknown as KernelEvent)).rejects.toThrow();
    await expect(kernel.ingest({ ...grantEvent(), actions: { a: 1 } } as unknown as KernelEvent)).rejects.toThrow();
    await expect(kernel.ingest({ ...grantEvent(), expiresAt: 123 } as unknown as KernelEvent)).rejects.toThrow();
    await expect(kernel.ingest({ ...grantEvent(), reason: 1 } as unknown as KernelEvent)).rejects.toThrow();
    await expect(kernel.ingest({ ...revokeEvent({ delegationId: 'dlg_1' }), delegationId: 1 } as unknown as KernelEvent)).rejects.toThrow();
    await expect(kernel.ingest({ ...revokeEvent({ delegationId: 'dlg_1' }), note: 1 } as unknown as KernelEvent)).rejects.toThrow();
    await expect(kernel.ingest(observationEvent({ onBehalfOf: '  ' }))).rejects.toThrow();
    await expect(kernel.ingest({ ...observationEvent(), onBehalfOf: 3 } as unknown as KernelEvent)).rejects.toThrow();

    const grant = await kernel.ingest(grantEvent({ principal: ALICE }));
    const eventId = nextEventId();
    const key = `idem_conflict_${counter}`;
    const first = await kernel.ingest({ ...revokeEvent({ delegationId: grant.delegationId! }), eventId, idempotencyKey: key });
    expect(first.terminal).toBe('COMMIT');
    const conflict = await kernel.ingest({ ...revokeEvent({ delegationId: grant.delegationId!, note: 'Different note' }), eventId, idempotencyKey: key });
    expect(conflict.terminal).toBe('BLOCKED');
    expect(conflict.code).toBe('IDEMPOTENCY_KEY_CONFLICT');
  });

  it('clarifies approval authority for self-owned, delegated, and creation proposals', async () => {
    const adapter = new FixtureAdapter(thingEntity(), REVIEWED_THING_MANIFESTS);
    const c = clock(T0);
    const kernel = await Sluice.create({ providers: [adapter], clock: c.clock });

    // Owner request about their own entity: only that entity owner confirms.
    const own = await kernel.ingest(
      requestEvent({ adapterId: 'fixture', actionName: 'thing.remove', args: { id: 'thing-1' }, principal: ALICE_LOCAL }),
    );
    expect(own.terminal).toBe('DEFERRED');
    const ownDigest = kernel.getPendingProposals(ALICE_LOCAL)[0]!.proposalDigest;
    for (const approver of [BOB_LOCAL, CAROL_LOCAL, OBSERVER_LOCAL, AGENT_LOCAL]) {
      const attempt = await kernel.ingest(decisionEvent(own.proposalId!, { principal: approver, occurredAt: T0, expectedDigest: ownDigest }));
      expect(attempt.terminal).toBe('BLOCKED');
      expect(attempt.code, approver.id).toBe('APPROVAL_UNAUTHORIZED');
    }
    c.set(T1);
    const rejected = await kernel.ingest(decisionEvent(own.proposalId!, { principal: ALICE_LOCAL, decision: 'reject', occurredAt: T1 }));
    expect(rejected.code).toBe('PROPOSAL_REJECTED');

    // A delegated requester's proposal is still confirmed by the entity owner.
    const grant = await kernel.ingest(grantEvent({ principal: ALICE_LOCAL, actions: ['fixture.thing.remove'], scopes: ['local:thing'] }));
    const delegated = await kernel.ingest(
      requestEvent({ adapterId: 'fixture', actionName: 'thing.remove', args: { id: 'thing-1' }, principal: AGENT_LOCAL }),
    );
    expect(delegated.terminal).toBe('DEFERRED');
    const delegatedDigest = kernel.getPendingProposals(ALICE_LOCAL)[0]!.proposalDigest;
    const wrongApprover = await kernel.ingest(decisionEvent(delegated.proposalId!, { principal: BOB_LOCAL, expectedDigest: delegatedDigest }));
    expect(wrongApprover.code).toBe('APPROVAL_UNAUTHORIZED');
    const rightApprover = await kernel.ingest(decisionEvent(delegated.proposalId!, { principal: ALICE_LOCAL, expectedDigest: delegatedDigest }));
    expect(rightApprover.terminal).toBe('COMMIT');
    expect(rightApprover.delegationId).toBe(grant.delegationId);

    // Creation by an owner: the same owner confirms; another owner is unauthorized.
    const ownerCreate = await kernel.ingest(
      requestEvent({ adapterId: 'fixture', actionName: 'thing.create', args: { id: 'thing-2', label: 'Own' }, principal: ALICE_LOCAL }),
    );
    expect(ownerCreate.terminal).toBe('DEFERRED');
    const ownerCreateDigest = kernel.getPendingProposals(ALICE_LOCAL)[0]!.proposalDigest;
    const otherOwner = await kernel.ingest(decisionEvent(ownerCreate.proposalId!, { principal: BOB_LOCAL, expectedDigest: ownerCreateDigest }));
    expect(otherOwner.code).toBe('APPROVAL_UNAUTHORIZED');
    const selfOwner = await kernel.ingest(decisionEvent(ownerCreate.proposalId!, { principal: ALICE_LOCAL, expectedDigest: ownerCreateDigest }));
    expect(selfOwner.terminal).toBe('COMMIT');
    expect(selfOwner.code).toBe('PROPOSAL_EXECUTED');

    // Creation by a collaborator: scoped owner confirmation; an owner without the scope is denied.
    const collaborator = new FixtureAdapter(null, REVIEWED_THING_MANIFESTS);
    const kernel2 = await Sluice.create({ providers: [collaborator], clock: c.clock });
    const collabCreate = await kernel2.ingest(
      requestEvent({ adapterId: 'fixture', actionName: 'thing.create', args: { id: 'thing-3', label: 'Collab' }, principal: CAROL_LOCAL }),
    );
    expect(collabCreate.terminal).toBe('DEFERRED');
    expect(kernel2.getPendingProposals(ALICE_LOCAL)).toHaveLength(1);
    expect(kernel2.getPendingProposals(BOB_LOCAL)).toHaveLength(1);
    const noScopeOwner: Principal = { id: 'alice', role: 'owner', scopes: ['other:scope'] };
    const pendingDigest = kernel2.getPendingProposals(ALICE_LOCAL)[0]!.proposalDigest;
    const outOfScope = await kernel2.ingest(decisionEvent(collabCreate.proposalId!, { principal: noScopeOwner, expectedDigest: pendingDigest }));
    expect(outOfScope.code).toBe('SCOPE_DENIED');
    const ok = await kernel2.ingest(decisionEvent(collabCreate.proposalId!, { principal: BOB_LOCAL, expectedDigest: pendingDigest }));
    expect(ok.terminal).toBe('COMMIT');
    // Self-owned creation proposals stay with their requester.
    const aliceKernel = await Sluice.create({ providers: [new FixtureAdapter(null, REVIEWED_THING_MANIFESTS)], clock: c.clock });
    await aliceKernel.ingest(
      requestEvent({ adapterId: 'fixture', actionName: 'thing.create', args: { id: 'thing-4', label: 'Mine' }, principal: ALICE_LOCAL }),
    );
    expect(aliceKernel.getPendingProposals(ALICE_LOCAL)).toHaveLength(1);
    expect(aliceKernel.getPendingProposals(BOB_LOCAL)).toHaveLength(0);
  });

  it('runs delegated read-only actions and approved read-only proposals with their output and delegation', async () => {
    const adapter = new FixtureAdapter(thingEntity(), THING_MANIFESTS);
    const kernel = await Sluice.create({ providers: [adapter], clock: () => T0 });
    const grant = await kernel.ingest(grantEvent({ principal: ALICE_LOCAL, scopes: ['local:thing'], actions: ['fixture.thing.show'] }));
    expect(grant.terminal).toBe('COMMIT');
    const shown = await kernel.ingestWithOutput(
      requestEvent({ adapterId: 'fixture', actionName: 'thing.show', args: { id: 'thing-1' }, principal: AGENT_LOCAL }),
    );
    expect(shown.record.terminal).toBe('COMMIT');
    expect(shown.record.code).toBe('EXECUTED');
    expect(shown.record.delegationId).toBe(grant.delegationId);
    expect(shown.output).toEqual({ id: 'thing-1', label: 'Original' });
    expect(Object.isFrozen(shown.output)).toBe(true);
    expect(JSON.stringify(shown.record)).not.toContain('Original');
    // The plain ingest call returns only the run record.
    const plain = await kernel.ingest(
      requestEvent({ adapterId: 'fixture', actionName: 'thing.show', args: { id: 'thing-1' }, principal: AGENT_LOCAL }),
    );
    expect(Object.keys(plain)).not.toContain('output');

    // A read-only proposal deferred by a custom policy answers from the current live state once approved.
    const review = new FixtureAdapter(thingEntity(), THING_MANIFESTS);
    const kernel2 = await Sluice.create({
      providers: [review],
      clock: () => T0,
      policyEvaluator: () => ({ outcome: 'require_approval', code: 'READ_REVIEW', reason: 'Reviewed read' }),
    });
    const deferred = await kernel2.ingest(
      requestEvent({ adapterId: 'fixture', actionName: 'thing.show', args: { id: 'thing-1' }, principal: ALICE_LOCAL }),
    );
    expect(deferred.terminal).toBe('DEFERRED');
    const digest = kernel2.getPendingProposals(ALICE_LOCAL)[0]!.proposalDigest;
    review.entity = { ...review.entity!, version: 2, data: { ...review.entity!.data, label: 'Changed externally' } };
    const approved = await kernel2.ingestWithOutput(
      decisionEvent(deferred.proposalId!, { principal: ALICE_LOCAL, expectedDigest: digest }),
    );
    expect(approved.record.terminal).toBe('COMMIT');
    expect(approved.record.code).toBe('PROPOSAL_EXECUTED');
    expect(approved.output).toEqual({ id: 'thing-1', label: 'Changed externally' });
    expect(review.contexts.at(-1)?.proposalId).toBe(deferred.proposalId);
    expect(review.contexts.at(-1)?.principal.id).toBe(ALICE_LOCAL.id);

    // A delegated read-only proposal is executed under the requester's delegation.
    const delegatedAdapter = new FixtureAdapter(thingEntity(), THING_MANIFESTS);
    const kernel3 = await Sluice.create({
      providers: [delegatedAdapter],
      clock: () => T0,
      policyEvaluator: () => ({ outcome: 'require_approval', code: 'READ_REVIEW', reason: 'Reviewed read' }),
    });
    const grant3 = await kernel3.ingest(grantEvent({ principal: ALICE_LOCAL, scopes: ['local:thing'], actions: ['fixture.thing.show'] }));
    const delegatedRead = await kernel3.ingest(
      requestEvent({ adapterId: 'fixture', actionName: 'thing.show', args: { id: 'thing-1' }, principal: AGENT_LOCAL }),
    );
    expect(delegatedRead.terminal).toBe('DEFERRED');
    const digest3 = kernel3.getPendingProposals(ALICE_LOCAL)[0]!.proposalDigest;
    const approvedRead = await kernel3.ingestWithOutput(
      decisionEvent(delegatedRead.proposalId!, { principal: ALICE_LOCAL, expectedDigest: digest3 }),
    );
    expect(approvedRead.record.terminal).toBe('COMMIT');
    expect(approvedRead.record.delegationId).toBe(grant3.delegationId);
    expect(approvedRead.output).toEqual({ id: 'thing-1', label: 'Original' });
    expect(delegatedAdapter.contexts.at(-1)?.principal.id).toBe(AGENT_LOCAL.id);
    expect(delegatedAdapter.contexts.at(-1)?.delegationId).toBe(grant3.delegationId);
  });

  it('reads live state and answers approved read-only proposals as the requester', async () => {
    const base = thingEntity();
    const reads: string[] = [];
    const contexts: ActionExecutionContext[] = [];
    const scoped: CapabilityProvider = {
      adapterId: 'fixture',
      listManifests: () => THING_MANIFESTS,
      readEntity: (ref, principal) => {
        reads.push(principal.id);
        if (base.ref.entityId !== ref.entityId || principal.id !== ALICE.id) return null;
        return structuredClone(base);
      },
      execute: (name, _args, ctx) => {
        contexts.push(ctx);
        if (name === 'thing.show') return { ok: true, data: cloneFrozen({ viewer: ctx.principal.id }) };
        return { ok: false, errorCode: 'UNKNOWN_ACTION', errorMessage: name };
      },
    };
    const kernel = await Sluice.create({
      providers: [scoped],
      clock: () => T0,
      policyEvaluator: () => ({ outcome: 'require_approval', code: 'READ_REVIEW', reason: 'Reviewed read' }),
    });
    const deferred = await kernel.ingest(
      requestEvent({ adapterId: 'fixture', actionName: 'thing.show', args: { id: 'thing-1' }, principal: CAROL_LOCAL }),
    );
    expect(deferred.terminal).toBe('DEFERRED');
    const pending = kernel.getPendingProposals(ALICE_LOCAL);
    expect(pending).toHaveLength(1);
    expect(pending[0]?.beforeSnapshot).toBeNull();
    const approved = await kernel.ingestWithOutput(
      decisionEvent(deferred.proposalId!, { principal: ALICE_LOCAL, expectedDigest: pending[0]!.proposalDigest }),
    );
    expect(approved.record.terminal).toBe('COMMIT');
    expect(approved.record.code).toBe('PROPOSAL_EXECUTED');
    expect(approved.record.delegationId ?? null).toBeNull();
    expect(approved.output).toEqual({ viewer: CAROL.id });
    expect(contexts.at(-1)?.principal.id).toBe(CAROL.id);
    expect(contexts.at(-1)?.delegationId).toBeUndefined();
    expect(reads.at(-1)).toBe(CAROL.id);
    expect(kernel.getPendingProposals(ALICE_LOCAL)).toHaveLength(0);

    const delegatedContexts: ActionExecutionContext[] = [];
    const delegatedReads: string[] = [];
    const delegatedAdapter: CapabilityProvider = {
      adapterId: 'fixture',
      listManifests: () => THING_MANIFESTS,
      readEntity: (ref, principal) => {
        delegatedReads.push(principal.id);
        if (base.ref.entityId !== ref.entityId) return null;
        return principal.id === AGENT_LOCAL.id ? structuredClone(base) : null;
      },
      execute: (name, _args, ctx) => {
        delegatedContexts.push(ctx);
        if (name === 'thing.show') return { ok: true, data: cloneFrozen({ viewer: ctx.principal.id }) };
        return { ok: false, errorCode: 'UNKNOWN_ACTION', errorMessage: name };
      },
    };
    const kernel2 = await Sluice.create({
      providers: [delegatedAdapter],
      clock: () => T0,
      policyEvaluator: () => ({ outcome: 'require_approval', code: 'READ_REVIEW', reason: 'Reviewed read' }),
    });
    const grant = await kernel2.ingest(
      grantEvent({ principal: ALICE_LOCAL, scopes: ['local:thing'], actions: ['fixture.thing.show'] }),
    );
    const delegatedRead = await kernel2.ingest(
      requestEvent({ adapterId: 'fixture', actionName: 'thing.show', args: { id: 'thing-1' }, principal: AGENT_LOCAL }),
    );
    expect(delegatedRead.terminal).toBe('DEFERRED');
    const pending2 = kernel2.getPendingProposals(ALICE_LOCAL);
    expect(pending2).toHaveLength(1);
    expect(pending2[0]?.beforeSnapshot?.ownerId).toBe(ALICE.id);
    const approved2 = await kernel2.ingestWithOutput(
      decisionEvent(delegatedRead.proposalId!, { principal: ALICE_LOCAL, expectedDigest: pending2[0]!.proposalDigest }),
    );
    expect(approved2.record.terminal).toBe('COMMIT');
    expect(approved2.record.code).toBe('PROPOSAL_EXECUTED');
    expect(approved2.record.delegationId).toBe(grant.delegationId);
    expect(approved2.output).toEqual({ viewer: AGENT_LOCAL.id });
    expect(delegatedContexts.at(-1)?.principal.id).toBe(AGENT_LOCAL.id);
    expect(delegatedContexts.at(-1)?.delegationId).toBe(grant.delegationId);
    expect(delegatedReads.at(-1)).toBe(AGENT_LOCAL.id);
  });

  it('creates and queries todos with optional fields through the example adapter', async () => {
    const todo = todoAdapter();
    const kernel = await Sluice.create({ providers: [todo], clock: () => T0 });
    const created = await kernel.ingest(
      requestEvent({
        adapterId: 'local-todo',
        actionName: 'todo.create',
        args: {
          id: 'todo-3',
          title: 'Plan the week',
          dueAt: '2026-01-12T08:00:00.000Z',
          tags: ['planning', 'home'],
          meta: { color: 'blue', priority: 2 },
        },
        principal: ALICE,
      }),
    );
    expect(created.terminal).toBe('COMMIT');
    expect(created.code).toBe('EXECUTED');
    expect(created.beforeVersion).toBeNull();
    expect(created.afterVersion).toBe(1);
    expect(created.verification?.ok).toBe(true);
    expect(todo.get('todo-3')?.ownerId).toBe(ALICE.id);
    expect(todo.get('todo-3')?.tags).toEqual(['planning', 'home']);
    const snapshot = await todo.readEntity({ adapterId: 'local-todo', entityType: 'todo', entityId: 'todo-3' }, ALICE);
    expect(snapshot?.data).toMatchObject({ dueAt: '2026-01-12T08:00:00.000Z', tags: ['planning', 'home'], meta: { color: 'blue', priority: 2 } });

    const duplicate = await kernel.ingest(
      requestEvent({ adapterId: 'local-todo', actionName: 'todo.create', args: { id: 'todo-3', title: 'Again' }, principal: ALICE }),
    );
    expect(duplicate.terminal).toBe('BLOCKED');
    expect(duplicate.code).toBe('ENTITY_ALREADY_EXISTS');

    const minimal = await kernel.ingest(
      requestEvent({ adapterId: 'local-todo', actionName: 'todo.create', args: { id: 'todo-4', title: 'Minimal' }, principal: ALICE }),
    );
    expect(minimal.terminal).toBe('COMMIT');
    expect(todo.get('todo-4')?.dueAt).toBeUndefined();
    expect(todo.get('todo-4')?.tags).toBeUndefined();

    const listed = await kernel.ingestWithOutput(
      requestEvent({ adapterId: 'local-todo', actionName: 'todo.list', args: {}, principal: ALICE }),
    );
    expect(listed.record.terminal).toBe('COMMIT');
    const items = (listed.output?.items as Array<{ id: string }>).map((item) => item.id).sort();
    expect(items).toEqual(['todo-1', 'todo-3', 'todo-4']);
    const badMeta = await kernel.ingest(
      requestEvent({ adapterId: 'local-todo', actionName: 'todo.create', args: { id: 'todo-5', title: 'Bad', meta: { priority: 9 } }, principal: ALICE }),
    );
    expect(badMeta.code).toBe('ARG_OUT_OF_RANGE');

    // A delegated actor creates items in its own name; owned entities stay with the acting principal.
    const agentTodo = todoAdapter();
    const kernel2 = await Sluice.create({ providers: [agentTodo], clock: () => T0 });
    const agentCreate = await kernel2.ingest(
      requestEvent({ adapterId: 'local-todo', actionName: 'todo.create', args: { id: 'todo-agent', title: 'Agent item' }, principal: AGENT }),
    );
    expect(agentCreate.terminal).toBe('COMMIT');
    expect(agentTodo.get('todo-agent')?.ownerId).toBe(AGENT.id);
    const cannotTouchAlice = await kernel2.ingest(
      requestEvent({ adapterId: 'local-todo', actionName: 'todo.complete', args: { id: 'todo-1' }, principal: AGENT }),
    );
    expect(cannotTouchAlice.code).toBe('ENTITY_OWNER_MISMATCH');
    const grant = await kernel2.ingest(grantEvent({ actions: ['local-todo.todo.complete'], expiresAt: T2 }));
    const deferred = await kernel2.ingest(
      requestEvent({ adapterId: 'local-todo', actionName: 'todo.complete', args: { id: 'todo-1' }, principal: AGENT }),
    );
    expect(deferred.terminal).toBe('DEFERRED');
    expect(deferred.delegationId).toBe(grant.delegationId);
    const digest = kernel2.getPendingProposals(ALICE)[0]!.proposalDigest;
    const approved = await kernel2.ingest(decisionEvent(deferred.proposalId!, { principal: ALICE, expectedDigest: digest }));
    expect(approved.terminal).toBe('COMMIT');
    expect(approved.delegationId).toBe(grant.delegationId);
    expect(agentTodo.get('todo-1')?.done).toBe(true);
  });
});

describe('P0 retention, archive, hash chain and proposal redaction contracts', () => {
  it('bounds the retained run window and hands aged-out runs to the archive as a verifiable hash chain', async () => {
    const archive = new MemoryRunArchive();
    const store = new MemorySnapshotStore();
    await expect(Sluice.create({ policy: { maxRetainedRuns: 0 } })).rejects.toThrow(RangeError);
    await expect(Sluice.create({ policy: { maxRetainedRuns: 100_001 } })).rejects.toThrow(RangeError);
    await expect(Sluice.create({ policy: { maxRetainedRuns: 1.5 } })).rejects.toThrow(RangeError);
    expect((await Sluice.create({ policy: { maxRetainedRuns: 1 } })).listManifests()).toEqual([]);

    const kernel = await Sluice.create({
      providers: [todoAdapter()],
      clock: () => T0,
      store,
      archive,
      policy: { maxRetainedRuns: 3 },
    });
    const runIds: string[] = [];
    for (let i = 0; i < 5; i += 1) {
      const record = await kernel.ingest(requestEvent({ adapterId: 'local-todo', actionName: 'todo.list', args: {}, principal: ALICE }));
      expect(record.code).toBe('EXECUTED');
      runIds.push(record.runId);
    }
    const window = kernel.getRunRecords(ALICE);
    expect(window).toHaveLength(3);
    expect(window.map((r) => r.seq)).toEqual([3, 4, 5]);
    const archived = archive.listRuns();
    expect(archived.map((r) => r.runId)).toEqual(runIds.slice(0, 2));
    expect(archived.map((r) => r.seq)).toEqual([1, 2]);
    const batches = archive.listBatches();
    expect(batches).toHaveLength(2);
    for (const batch of batches) {
      expect(batch.headHash).toBe(batch.runs[batch.runs.length - 1]!.recordHash);
      expect(verifyRunChain(batch.runs, batch.runs[0]!.prevHash)).toBe(true);
    }
    expect(verifyRunChain(archived, null)).toBe(true);
    expect(verifyRunChain(window, batches.at(-1)!.headHash)).toBe(true);
    expect(verifyRunChain(window, null)).toBe(false);
    expect(verifyRunChain(window, 'f'.repeat(64))).toBe(false);
    const { recordHash, ...firstBody } = window[0]!;
    expect(recordHash).toBe(sha256Canonical(firstBody));
    const forged = window.map((r, i) => (i === 1 ? { ...r, summary: 'Edited later' } : r));
    expect(verifyRunChain(forged, batches.at(-1)!.headHash)).toBe(false);
    const readView = archive.listBatches();
    expect(Object.isFrozen(readView)).toBe(true);
    expect(Object.isFrozen(readView[0]!.runs)).toBe(true);
    const persisted = await store.load();
    expect(validateSnapshot(persisted).runs).toHaveLength(3);
  });

  it('archives only after the final save commits and retries a failed archive append on the next write', async () => {
    class FlakyArchive implements RunArchive {
      readonly inner = new MemoryRunArchive();
      failuresLeft = 1;
      append(batch: ArchivedRunBatch): void {
        if (this.failuresLeft > 0) {
          this.failuresLeft -= 1;
          throw new Error('archive offline');
        }
        this.inner.append(batch);
      }
    }

    const flaky = new FlakyArchive();
    const store = new CountingStore();
    const kernel = await Sluice.create({
      providers: [todoAdapter()],
      clock: () => T0,
      store,
      archive: flaky,
      policy: { maxRetainedRuns: 2 },
    });
    const list = () => kernel.ingest(requestEvent({ adapterId: 'local-todo', actionName: 'todo.list', args: {}, principal: ALICE }));
    await list();
    await list();
    expect(kernel.getRunRecords(ALICE)).toHaveLength(2);
    expect(flaky.inner.listBatches()).toHaveLength(0);

    // The third write trims run 1; the final save fails, so the batch is discarded with the draft.
    store.failAt.add(3);
    await expect(list()).rejects.toThrow();
    expect(flaky.inner.listBatches()).toHaveLength(0);
    expect(store.saves).toBe(3);
    expect(kernel.getRunRecords(ALICE)).toHaveLength(2);
    store.failAt.clear();

    // The next committed write trims run 1; the archive outage is absorbed and queued for retry.
    const fourth = await list();
    expect(fourth.seq).toBe(3);
    expect(flaky.inner.listBatches()).toHaveLength(0);
    expect(flaky.failuresLeft).toBe(0);
    expect(kernel.getRunRecords(ALICE).map((r) => r.seq)).toEqual([2, 3]);

    // The following committed write delivers both queued batches in order.
    const fifth = await list();
    expect(fifth.seq).toBe(4);
    const delivered = flaky.inner.listRuns();
    expect(delivered.map((r) => r.seq)).toEqual([1, 2]);
    expect(flaky.inner.listBatches()).toHaveLength(2);
    expect(verifyRunChain(delivered, null)).toBe(true);
    const window = kernel.getRunRecords(ALICE);
    expect(window.map((r) => r.seq)).toEqual([3, 4]);
    expect(verifyRunChain(window, flaky.inner.listBatches().at(-1)!.headHash)).toBe(true);
  });

  it('sizes the idempotency window independently of the retained run window', async () => {
    const store = new MemorySnapshotStore();
    await expect(Sluice.create({ policy: { maxRetainedIdempotencyKeys: 0 } })).rejects.toThrow(RangeError);
    await expect(Sluice.create({ policy: { maxRetainedIdempotencyKeys: 100_001 } })).rejects.toThrow(RangeError);
    await expect(Sluice.create({ policy: { maxRetainedIdempotencyKeys: 1.5 } })).rejects.toThrow(RangeError);
    expect((await Sluice.create({ policy: { maxRetainedIdempotencyKeys: 1 } })).listManifests()).toEqual([]);

    const kernel = await Sluice.create({
      providers: [todoAdapter()],
      clock: () => T0,
      store,
      policy: { maxRetainedRuns: 2, maxRetainedIdempotencyKeys: 5 },
    });
    const events: ActionRequestEvent[] = [];
    for (let i = 0; i < 5; i += 1) {
      const event = requestEvent({ adapterId: 'local-todo', actionName: 'todo.list', args: {}, principal: ALICE });
      events.push(event);
      expect((await kernel.ingest(event)).code).toBe('EXECUTED');
    }
    expect(kernel.getRunRecords(ALICE).map((r) => r.seq)).toEqual([4, 5]);
    const persisted = (await store.load())!;
    expect(persisted.runs).toHaveLength(2);
    expect(persisted.idempotencyRecords.map((r) => r.key)).toEqual(events.map((e) => e.idempotencyKey));

    const replay = await kernel.ingest(events[0]!);
    expect(replay.terminal).toBe('SILENT');
    expect(replay.code).toBe('DUPLICATE_IDEMPOTENCY_KEY');
    const conflict = await kernel.ingest(
      requestEvent({
        adapterId: 'local-todo',
        actionName: 'todo.complete',
        args: { id: 'todo-1' },
        principal: ALICE,
        idempotencyKey: events[0]!.idempotencyKey,
      }),
    );
    expect(conflict.terminal).toBe('BLOCKED');
    expect(conflict.code).toBe('IDEMPOTENCY_KEY_CONFLICT');
    expect(kernel.getRunRecords(ALICE).map((r) => r.seq)).toEqual([4, 5]);
    expect((await store.load())!.idempotencyRecords).toHaveLength(5);
  });

  it('ages out idempotency records when the idempotency window is narrower than the run window', async () => {
    const store = new MemorySnapshotStore();
    const kernel = await Sluice.create({
      providers: [todoAdapter()],
      clock: () => T0,
      store,
      policy: { maxRetainedRuns: 5, maxRetainedIdempotencyKeys: 2 },
    });
    const events: ActionRequestEvent[] = [];
    for (let i = 0; i < 4; i += 1) {
      const event = requestEvent({ adapterId: 'local-todo', actionName: 'todo.list', args: {}, principal: ALICE });
      events.push(event);
      expect((await kernel.ingest(event)).code).toBe('EXECUTED');
    }
    expect(kernel.getRunRecords(ALICE).map((r) => r.seq)).toEqual([1, 2, 3, 4]);
    const persisted = (await store.load())!;
    expect(persisted.idempotencyRecords.map((r) => r.key)).toEqual(events.slice(2).map((e) => e.idempotencyKey));

    const duplicate = await kernel.ingest(events[3]!);
    expect(duplicate.terminal).toBe('SILENT');
    expect(duplicate.code).toBe('DUPLICATE_IDEMPOTENCY_KEY');
    const agedOut = await kernel.ingest(events[0]!);
    expect(agedOut.terminal).toBe('COMMIT');
    expect(agedOut.code).toBe('EXECUTED');
    expect(agedOut.seq).toBe(5);
  });

  it('validates schema version 3 snapshots including delegation rows and run hashes', async () => {
    const empty = createEmptySnapshot(T0);
    expect(validateSnapshot(empty)).toEqual(empty);
    expect(() => validateSnapshot({ ...empty, schemaVersion: 2 })).toThrow(StorageCorruptionError);
    expect(validateSnapshot({ ...empty, delegations: [] }).delegations).toEqual([]);
    expect(() => validateSnapshot({ ...empty, delegations: undefined })).toThrow(StorageCorruptionError);
    expect(() => validateSnapshot({ ...empty, delegations: 'none' })).toThrow(StorageCorruptionError);

    const store = new MemorySnapshotStore();
    const kernel = await Sluice.create({ store, clock: () => T0 });
    const granted = await kernel.ingest(grantEvent());
    expect(granted.terminal).toBe('COMMIT');
    const persisted = (await store.load())!;
    expect(validateSnapshot(persisted).delegations).toHaveLength(1);
    const clone = () => structuredClone(persisted);
    const badRows: Array<Record<string, unknown>> = [
      { delegationId: 'bad id!' },
      { fromOwnerId: AGENT.id },
      { toPrincipalId: ALICE.id },
      { toPrincipalId: 'bad id!' },
      { scopes: [] },
      { scopes: ['local todo'] },
      { scopes: 'local:todo' },
      { actions: [] },
      { actions: ['not safe!'] },
      { issuedAt: '2026-01-10 09:00' },
      { issuedAt: T2 },
      { expiresAt: T0 },
      { revokedAt: 'yesterday' },
      { reason: 5 },
    ];
    for (const patch of badRows) {
      const copy = clone();
      Object.assign(copy.delegations[0]!, patch);
      expect(() => validateSnapshot(copy), JSON.stringify(patch)).toThrow(StorageCorruptionError);
    }
    const duplicated = clone();
    duplicated.delegations.push({ ...duplicated.delegations[0]! });
    expect(() => validateSnapshot(duplicated)).toThrow(StorageCorruptionError);

    const badHash = clone();
    (badHash.runs[0] as { recordHash: string }).recordHash = 'not-a-hash';
    expect(() => validateSnapshot(badHash)).toThrow(StorageCorruptionError);
    const badPrev = clone();
    (badPrev.runs[0] as { prevHash: string }).prevHash = 'short';
    expect(() => validateSnapshot(badPrev)).toThrow(StorageCorruptionError);
  });

  it('keeps confirmation payloads while pending and redacts them across terminal transitions', async () => {
    const todo = todoAdapter([
      { id: 'todo-1', ownerId: ALICE.id, title: 'Initial task' },
    ]);
    const store = new MemorySnapshotStore();
    const c = clock(T0);
    const kernel = await Sluice.create({ providers: [todo], store, clock: c.clock });
    const findProposal = async (id: string): Promise<Proposal | undefined> =>
      (await store.load())?.proposals.find((p) => p.id === id);

    // Approve -> executed.
    const d1 = await kernel.ingest(requestEvent({ adapterId: 'local-todo', actionName: 'todo.complete', args: { id: 'todo-1' } }));
    const open1 = await findProposal(d1.proposalId!);
    expectActive(open1);
    expect(open1?.beforeSnapshot?.ownerId).toBe(ALICE.id);
    c.set(T1);
    const approved = await kernel.ingest(decisionEvent(d1.proposalId!, { expectedDigest: open1!.proposalDigest }));
    expect(approved.terminal).toBe('COMMIT');
    const done1 = await findProposal(d1.proposalId!);
    expect(done1?.status).toBe('executed');
    expectRedacted(done1);
    expect(done1?.proposalDigest).toBe(open1!.proposalDigest);

    // Reject -> rejected.
    const d2 = await kernel.ingest(requestEvent({ adapterId: 'local-todo', actionName: 'todo.complete', args: { id: 'todo-1' }, occurredAt: T1 }));
    const open2 = await findProposal(d2.proposalId!);
    expectActive(open2);
    const rejected = await kernel.ingest(decisionEvent(d2.proposalId!, { decision: 'reject', occurredAt: T1 }));
    expect(rejected.code).toBe('PROPOSAL_REJECTED');
    const done2 = await findProposal(d2.proposalId!);
    expect(done2?.status).toBe('rejected');
    expectRedacted(done2);
    expect(done2?.proposalDigest).toBe(open2!.proposalDigest);

    // Expire -> expired.
    const d3 = await kernel.ingest(requestEvent({ adapterId: 'local-todo', actionName: 'todo.complete', args: { id: 'todo-1' }, occurredAt: T1 }));
    const open3 = await findProposal(d3.proposalId!);
    c.set(T3);
    const expired = await kernel.ingest(decisionEvent(d3.proposalId!, { occurredAt: T3, expectedDigest: open3!.proposalDigest }));
    expect(expired.code).toBe('PROPOSAL_EXPIRED');
    const done3 = await findProposal(d3.proposalId!);
    expect(done3?.status).toBe('expired');
    expectRedacted(done3);

    // Supersede -> superseded (and the newer proposal stays active).
    const d4 = await kernel.ingest(requestEvent({ adapterId: 'local-todo', actionName: 'todo.complete', args: { id: 'todo-1' }, occurredAt: T3 }));
    const d4Next = await kernel.ingest(
      requestEvent({ adapterId: 'local-todo', actionName: 'todo.complete', args: { id: 'todo-1' }, occurredAt: T3, supersedePending: true }),
    );
    expect(d4Next.terminal).toBe('DEFERRED');
    const done4 = await findProposal(d4.proposalId!);
    expect(done4?.status).toBe('superseded');
    expectRedacted(done4);
    expectActive(await findProposal(d4Next.proposalId!));

    // Stale entity version -> superseded.
    const d5 = await kernel.ingest(requestEvent({ adapterId: 'local-todo', actionName: 'todo.complete', args: { id: 'todo-1' }, occurredAt: T3 }));
    const open5 = await findProposal(d5.proposalId!);
    todo.externalMutate('todo-1', { title: 'Edited elsewhere' });
    const stale = await kernel.ingest(decisionEvent(d5.proposalId!, { occurredAt: T3, expectedDigest: open5!.proposalDigest }));
    expect(stale.code).toBe('STALE_ENTITY_VERSION');
    const done5 = await findProposal(d5.proposalId!);
    expect(done5?.status).toBe('superseded');
    expectRedacted(done5);

    // Execution failure -> failed.
    const failStore = new MemorySnapshotStore();
    const failPrincipal: Principal = { id: ALICE.id, role: 'owner', scopes: ['stub:scope'] };
    const failStub: CapabilityProvider = {
      adapterId: 'failing-stub',
      listManifests: () => [
        {
          adapterId: 'failing-stub',
          actionName: 'stub.fail',
          version: '1.0.0',
          description: 'Simulated failing action requiring approval',
          readOnly: false,
          reversibility: 'compensatable',
          impact: 'medium',
          idempotent: false,
          defaultScope: 'stub:scope',
          targetEntity: { entityType: 'item', idParam: 'id' },
          params: { id: { type: 'string', minLength: 1, maxLength: 64 } },
          allowedRoles: ['owner'],
          requiresApproval: true,
          verifyMode: 'present',
        },
      ],
      readEntity: (ref) =>
        ref.entityId === 'item-1'
          ? {
              ref,
              version: 1,
              ownerId: ALICE.id,
              scope: 'stub:scope',
              data: { id: 'item-1' },
              observedAt: T3,
            }
          : null,
      execute: () => ({ ok: false, errorCode: 'STUB_EXECUTION_FAILED', errorMessage: 'Simulated failure' }),
    };
    const failKernel = await Sluice.create({ providers: [failStub], store: failStore, clock: () => T3 });
    const findFailProposal = async (id: string): Promise<Proposal | undefined> =>
      (await failStore.load())?.proposals.find((p) => p.id === id);
    const d6 = await failKernel.ingest(
      requestEvent({ adapterId: 'failing-stub', actionName: 'stub.fail', args: { id: 'item-1' }, occurredAt: T3, principal: failPrincipal }),
    );
    const open6 = await findFailProposal(d6.proposalId!);
    expectActive(open6);
    const failed = await failKernel.ingest(
      decisionEvent(d6.proposalId!, { occurredAt: T3, expectedDigest: open6!.proposalDigest, principal: failPrincipal }),
    );
    expect(failed.terminal).toBe('HANDOVER');
    expect(failed.code).toBe('STUB_EXECUTION_FAILED');
    const done6 = await findFailProposal(d6.proposalId!);
    expect(done6?.status).toBe('failed');
    expectRedacted(done6);

    // Tampered stored payload -> failed.
    const tamperStore1 = new MemorySnapshotStore();
    const kTamper1 = await Sluice.create({ providers: [todoAdapter()], store: tamperStore1, clock: () => T0 });
    const dt = await kTamper1.ingest(requestEvent({ adapterId: 'local-todo', actionName: 'todo.complete', args: { id: 'todo-1' } }));
    const origDigest = kTamper1.getPendingProposals(ALICE)[0]!.proposalDigest;
    const mutated = structuredClone((await tamperStore1.load())!);
    (mutated.proposals[0] as { args: Record<string, unknown> }).args = { id: 'todo-2' };
    const tamperStore2 = new MemorySnapshotStore();
    await tamperStore2.save(mutated);
    const kTamper2 = await Sluice.create({ providers: [todoAdapter()], store: tamperStore2, clock: () => T1 });
    const tampered = await kTamper2.ingest(decisionEvent(dt.proposalId!, { expectedDigest: origDigest }));
    expect(tampered.code).toBe('TAMPERED_PROPOSAL');
    const doneTamper = (await tamperStore2.load())!.proposals[0]!;
    expect(doneTamper.status).toBe('failed');
    expectRedacted(doneTamper);
    expect(doneTamper.proposalDigest).toBe(origDigest);
  });

  it('recovers interrupted executing proposals on load, redacts on kernel error, and enforces snapshot invariants', async () => {
    const baseStore = new MemorySnapshotStore();
    const baseKernel = await Sluice.create({ providers: [todoAdapter()], store: baseStore, clock: () => T0 });
    const deferred = await baseKernel.ingest(requestEvent({ adapterId: 'local-todo', actionName: 'todo.complete', args: { id: 'todo-1' } }));
    const digest = baseKernel.getPendingProposals(ALICE)[0]!.proposalDigest;
    const snap = structuredClone((await baseStore.load())!);
    snap.proposals[0] = { ...snap.proposals[0]!, status: 'executing', resolvedAt: T1, resolvedBy: ALICE.id };

    // Snapshot invariants: open executing keeps its payload; terminal must be redacted; pending cannot be redacted.
    expect(validateSnapshot(snap).proposals[0]!.status).toBe('executing');
    const badOpen = structuredClone(snap);
    badOpen.proposals[0] = { ...badOpen.proposals[0]!, redacted: true };
    expect(() => validateSnapshot(badOpen)).toThrow(StorageCorruptionError);
    const badTerminal = structuredClone(snap);
    badTerminal.proposals[0] = { ...badTerminal.proposals[0]!, status: 'executed', redacted: false };
    expect(() => validateSnapshot(badTerminal)).toThrow(StorageCorruptionError);
    const leakyTerminal = structuredClone(snap);
    leakyTerminal.proposals[0] = { ...leakyTerminal.proposals[0]!, status: 'executed', redacted: true };
    expect(() => validateSnapshot(leakyTerminal)).toThrow(StorageCorruptionError);

    // Direct recovery and error containment both redact the payload.
    const recovered = recoverExecutingProposals(validateSnapshot(snap));
    expect(recovered.proposals[0]!.status).toBe('uncertain');
    expectRedacted(recovered.proposals[0]);
    expect(validateSnapshot(recovered).proposals[0]!.proposalDigest).toBe(digest);

    const draft = structuredClone(snap);
    const contained = containExecutingError(draft, T2, new Error('simulated crash'));
    expect(contained.terminal).toBe('HANDOVER');
    expect(contained.code).toBe('INTERNAL_ERROR');
    expect(contained.proposalId).toBe(deferred.proposalId);
    expect(draft.proposals[0]!.status).toBe('uncertain');
    expectRedacted(draft.proposals[0]);
    const quiet = containExecutingError(createEmptySnapshot(T0), T2, 'plain error');
    expect(quiet.scope).toBe('global');
    expect(quiet.code).toBe('INTERNAL_ERROR');

    // Loading a snapshot with an executing proposal surfaces it as uncertain and redacts on the next commit.
    const crashStore = new MemorySnapshotStore();
    await crashStore.save(snap);
    const restarted = await Sluice.create({ providers: [todoAdapter()], store: crashStore, clock: () => T2 });
    expect(restarted.getPendingProposals(ALICE)).toHaveLength(0);
    const again = await restarted.ingest(decisionEvent(deferred.proposalId!, { occurredAt: T2, expectedDigest: digest }));
    expect(again.terminal).toBe('HANDOVER');
    expect(again.code).toBe('PROPOSAL_ALREADY_RESOLVED');
    const persisted = (await crashStore.load())!.proposals[0]!;
    expect(persisted.status).toBe('uncertain');
    expectRedacted(persisted);
  });

  it('evaluates default policy floors and deep-freezes cloned values', () => {
    const evaluator: PolicyEvaluator = defaultPolicyEvaluator;
    const show = THING_MANIFESTS.find((m) => m.actionName === 'thing.show')!;
    const remove = THING_MANIFESTS.find((m) => m.actionName === 'thing.remove')!;
    const readDecision: PolicyDecision = evaluator({
      principal: ALICE_LOCAL,
      manifest: show,
      args: { id: 'thing-1' },
      targetSnapshot: thingEntity(),
      now: T0,
    });
    expect(readDecision.outcome).toBe('allow');
    const removeDecision = evaluator({
      principal: ALICE_LOCAL,
      manifest: remove,
      args: { id: 'thing-1' },
      targetSnapshot: thingEntity(),
      now: T0,
    });
    expect(removeDecision.outcome).toBe('require_approval');
    const frozen = cloneFrozen({ nested: { value: 1 } });
    expect(Object.isFrozen(frozen)).toBe(true);
    expect(Object.isFrozen(frozen.nested)).toBe(true);
  });
});
