# Adapter guide

An adapter is an external software plug-in. It implements `CapabilityProvider` from `src/manifest.ts` and declares its actions through `ActionManifest` entries. The kernel core stays unchanged as new adapters join.

## The contract

```ts
interface CapabilityProvider {
  readonly adapterId: string;
  listManifests(): readonly ActionManifest[];
  readEntity(ref: EntityRef, principal: Principal): Promise<EntitySnapshot | null> | EntitySnapshot | null;
  execute(
    actionName: string,
    args: Readonly<Record<string, unknown>>,
    ctx: ActionExecutionContext,
  ): Promise<ActionExecutionResult> | ActionExecutionResult;
}

interface ActionExecutionContext {
  readonly principal: Principal;
  readonly permitId: string | null;        // present for mutations
  readonly proposalId: string | null;      // present when confirmed from a proposal
  readonly delegationId?: string;          // present when acting under an active owner delegation
  readonly manifestVersion: string;
  readonly targetSnapshot: EntitySnapshot | null; // live state read before execution
  readonly now: string;
  readonly verifyPermit?: () => boolean;   // confirms the permit belongs to this action
}

interface ActionExecutionResult {
  readonly ok: boolean;
  readonly data?: Readonly<Record<string, unknown>>;
  readonly affectedRef?: EntityRef | null;
  readonly afterVersion?: number | null;
  readonly evidenceIds?: readonly string[];
  readonly errorCode?: string;
  readonly errorMessage?: string;
}
```

The contract describes an in-process adapter. A bridged adapter runs in a separate process; the host wraps it in a capability proxy that implements `CapabilityProvider` for the kernel. The proxy enforces the permit check host-side, unwraps the `{ snapshot }` reply of `read_entity` and forwards execution with the opaque `permitId`. The wire shapes are specified in [`../architecture/external-adapter-protocol.md`](../architecture/external-adapter-protocol.md) §4.

## Declaring manifests

Each manifest names:

| Field | Guidance |
|---|---|
| `adapterId`, `actionName`, `version` | Safe identifiers. Bump `version` when the contract changes; pending proposals from the old version supersede cleanly. |
| `description` | Human-readable summary for planners and operators. |
| `readOnly` | Read-only actions answer directly, return frozen `data` through `ingestWithOutput(event)` and skip approval gating, permits and action budget. Declaring `targetEntity` lets targeted reads verify ownership and delegations. |
| `reversibility`, `impact`, `requiresApproval` | Together with a locked target, these decide whether confirmation is required (the confirmation floor). |
| `targetEntity: { entityType, idParam, mode? }` | Required for mutating actions. `idParam` names a string parameter identifying the entity. `mode` defaults to `'existing'`; `'create'` verifies the entity is absent beforehand and pairs with `verifyMode: 'present'`. |
| `params` | Strict bounded schema: scalars (`string` with `minLength`/`maxLength`/`enum`, `integer`, `number`, `boolean`), optional fields (`optional: true`), bounded scalar arrays (`maxItems` in `0..64`), and shallow plain objects (`maxProperties` in `0..32`, scalar `fields`). Undeclared keys return `UNEXPECTED_ARG` and reserved object keys return `RESERVED_ARG_KEY`. |
| `allowedRoles` | Non-empty subset of `owner | collaborator | observer | system`. |
| `verifyMode: 'present' | 'absent'` | Required for mutating actions. `present` expects the entity after execution; `absent` expects deletion. |

## Reading entities

`readEntity(ref, principal)` returns the current live snapshot owned by external software:

```ts
{
  ref: { adapterId: 'local-todo', entityType: 'todo', entityId: 'todo-1' },
  version: 1,                 // monotonic, owned by your software
  ownerId: 'alice',
  scope: 'local:todo',
  data: { id: 'todo-1', title: 'Write plan', done: false },
  observedAt: '2026-01-10T08:00:00.000Z',
}
```

Return `null` when the entity is absent. The kernel checks that the returned `ref` matches the requested entity; other mismatches surface as `UPSTREAM_READ_INVALID`.

In-process adapters return `EntitySnapshot | null` directly. A bridged adapter answers `read_entity` with `{ snapshot: EntitySnapshot | null }`; the host proxy unwraps the reply so the kernel sees the same result in both shapes.

## Executing actions

1. Require a verified kernel permit for a mutation. In-process adapters receive `ctx.permitId` plus the `ctx.verifyPermit?.() === true` callback. Bridged adapters receive only the opaque `ctx.permitId`; the host proxy verifies the permit and enforces single dispatch before execution reaches the child process, so `ctx.verifyPermit` is absent there.
2. When modifying an existing entity owned by another principal, verify `ctx.delegationId !== undefined` (as `LocalTodoAdapter` does for delegated agent calls) and apply compare-and-swap against `ctx.targetSnapshot?.version` so stale proposals surface as a version conflict rather than overwriting fresh edits.
3. For creation actions (`mode: 'create'`), create the entity absent beforehand, assign ownership to `ctx.principal.id`, and return `affectedRef` and the initial `afterVersion` (for example `1`).
4. For read-only queries, return `ok: true` with plain-JSON `data`; callers receive it frozen from `ingestWithOutput(event).output`.
5. Return `ok: false` with an `errorCode` and `errorMessage` when the request is out of policy or the business rule declines.

The kernel re-reads the entity after execution and checks that it is present or absent as declared, that its owner matches (`ctx.principal.id` for creations, or the existing owner), and that `afterVersion` matches the reported value. An `affectedRef` outside the approved target is reported as `VERIFICATION_FAILED`.

The bundled example `LocalTodoAdapter` (`@steplessa/sluice/adapters/todo_adapter`) demonstrates all five patterns: `todo.list`, `todo.create` (with optional `dueAt`, `tags` array and `meta` object), `todo.rename`, `todo.complete` and `todo.delete`.

## Example: a minimal read + write adapter

```ts
import type { ActionManifest, CapabilityProvider, EntitySnapshot } from '@steplessa/sluice';

const manifests: ActionManifest[] = [
  {
    adapterId: 'notes',
    actionName: 'note.append',
    version: '1.0.0',
    description: 'Append a line to a note',
    readOnly: false,
    reversibility: 'compensatable',
    impact: 'low',
    idempotent: false,
    defaultScope: 'local:notes',
    targetEntity: { entityType: 'note', idParam: 'noteId' },
    params: {
      noteId: { type: 'string', minLength: 1, maxLength: 64 },
      line: { type: 'string', minLength: 1, maxLength: 500 },
    },
    allowedRoles: ['owner', 'collaborator', 'system'],
    requiresApproval: false,
    verifyMode: 'present',
  },
];

export function notesAdapter(store: Map<string, { ownerId: string; lines: string[]; version: number }>): CapabilityProvider {
  return {
    adapterId: 'notes',
    listManifests: () => manifests,
    readEntity(ref, principal): EntitySnapshot | null {
      const note = store.get(ref.entityId);
      if (!note) return null;
      return {
        ref,
        version: note.version,
        ownerId: note.ownerId,
        scope: 'local:notes',
        data: { lines: [...note.lines] },
        observedAt: new Date().toISOString(),
      };
    },
    execute(actionName, args, ctx) {
      if (actionName !== 'note.append') return { ok: false, errorCode: 'UNKNOWN_ACTION', errorMessage: actionName };
      if (!ctx.permitId || (ctx.verifyPermit && !ctx.verifyPermit())) {
        return { ok: false, errorCode: 'MISSING_PERMIT', errorMessage: 'A verified kernel permit is required' };
      }
      const id = String(args.noteId);
      const note = store.get(id);
      if (!note) return { ok: false, errorCode: 'NOTE_NOT_FOUND', errorMessage: id };
      if (ctx.targetSnapshot && ctx.targetSnapshot.version !== note.version) {
        return { ok: false, errorCode: 'NOTE_VERSION_CONFLICT', errorMessage: 'Note changed elsewhere' };
      }
      note.lines.push(String(args.line));
      note.version += 1;
      return { ok: true, affectedRef: ctx.targetSnapshot?.ref, afterVersion: note.version };
    },
  };
}
```

## Checklist for a new adapter

- [ ] `adapterId` is stable and matches every manifest.
- [ ] Mutating manifests declare `targetEntity` (`mode: 'create'` with `verifyMode: 'present'` for creations) and `verifyMode`.
- [ ] `readEntity` returns `null` for absent entities and returns a validated snapshot.
- [ ] `execute` requires a verified permit — `permitId` plus `verifyPermit?.() === true` for in-process adapters, or the host-verified opaque `permitId` for bridged adapters — checks `ctx.delegationId` when acting on another owner's entity, and applies version compare-and-swap.
- [ ] Read-only queries return plain-JSON `data` so callers receive it frozen via `ingestWithOutput(event)`.
- [ ] Domain vocabulary lives in the adapter file; `tests/architecture_guards.test.ts` confirms the core stays general.
