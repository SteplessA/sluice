# Core concepts

## Principal

A `Principal` is the identity behind every event:

```ts
interface Principal {
  readonly id: string;          // safe identifier, e.g. "alice"
  readonly role: 'owner' | 'collaborator' | 'observer' | 'system';
  readonly scopes: readonly string[]; // e.g. ["local:todo"], ["local:*"], ["*"]
}
```

- **owner** — owns entities, confirms proposals for entities they own, may run all allowed actions.
- **collaborator** — works with entities its grants cover; proposes actions that need owner confirmation.
- **observer** — read-only views and read-only actions.
- **system** — automation such as timers or sync jobs; proposes actions on an owner's entity and confirms through that owner.

Scope grants match exact scopes, `*`, or whole-segment wildcards such as `local:*`. Grants are validated as structured identifiers, so `local:todo*` is expressed as `local:todo` plus `local:*`.

## Identifiers

The kernel mints its own identifiers from `crypto.randomUUID()`: proposals use `prop_<uuid>`, permits `perm_<uuid>`, delegations `dlg_<uuid>` and run records `run_<uuid>`. Event identifiers (`eventId`) and `idempotencyKey` are supplied by the caller as safe identifiers; `delegationId` on a `delegation.grant` event is never read.

## EntitySnapshot

A read-only projection of a real object owned by external software:

```ts
interface EntitySnapshot {
  readonly ref: EntityRef;      // adapterId + entityType + entityId
  readonly version: number;     // monotonic version owned by external software
  readonly ownerId: string;
  readonly scope: string;
  readonly data: Readonly<Record<string, unknown>>;
  readonly observedAt: string;  // canonical UTC timestamp
}
```

Snapshots arrive from two sources: live reads through adapters, and external `observation` events. They are always deep-frozen copies.

## ActionManifest

Each adapter declares its actions:

```ts
interface ActionManifest {
  readonly adapterId: string;
  readonly actionName: string;
  readonly version: string;         // bumping it supersedes pending proposals
  readonly description: string;
  readonly readOnly: boolean;
  readonly reversibility: 'reversible' | 'compensatable' | 'irreversible';
  readonly impact: 'low' | 'medium' | 'high';
  readonly idempotent: boolean;
  readonly defaultScope: string;
  readonly targetEntity?: {
    readonly entityType: string;
    readonly idParam: string;
    readonly mode?: 'existing' | 'create'; // default 'existing'
  };
  readonly params: Readonly<Record<string, ParamFieldSpec>>;
  readonly allowedRoles: readonly PrincipalRole[];
  readonly requiresApproval: boolean;
  readonly verifyMode?: 'present' | 'absent'; // required for mutating actions
}
```

- Read-only actions run directly, return their frozen data via `ingestWithOutput(event)` and skip approval gating, permits and action budget. Declaring `targetEntity` on a read-only manifest enables entity ownership and delegation checks for targeted reads.
- Mutating actions declare `targetEntity` and `verifyMode`. In `'existing'` mode (the default), the kernel verifies the entity exists before execution; in `'create'` mode, the kernel verifies the entity is absent beforehand and requires `verifyMode: 'present'` so creation is confirmed afterwards.
- Parameter validation is strict and bounded: fields default to required or opt into `optional: true`, supporting scalars (`string`, `integer`, `number`, `boolean`), bounded scalar arrays (`maxItems` in `0..64`) and shallow plain objects (`maxProperties` in `0..32` with scalar `fields`). Undeclared keys return `UNEXPECTED_ARG` and reserved object keys such as `__proto__` return `RESERVED_ARG_KEY`.

## Proposal

A proposal is the durable record of a confirmation request:

| Field | Meaning |
|---|---|
| `requesterRole`, `requesterScopes` | Role and scope grants of the requesting principal, re-checked at confirmation time and used for creation-proposal approval routing. |
| `proposalDigest` | Digest over the full proposal: id, action contract, principal, role, scopes, scope, epoch, target, expected version, arguments, reason, created-at and expiry. SHA-256 by default; HMAC-SHA256 when `integrityKey` is configured. |
| `beforeSnapshot` | Live entity state at request time (`null` for creation proposals); drives ownership, version and delta checks while open. |
| `expectedEntityVersion` | Optimistic lock for mutating actions. If external software changes the entity, confirmation returns `STALE_ENTITY_VERSION` and supersedes the proposal; read-only proposals answer from the current live state. |
| `epoch` | Per `(principal, scope)` turn counter. A newer accepted request with `supersedePending: true` bumps the epoch and supersedes older pending proposals. |
| `expiresAt` | Confirmation window, default from ledger policy or `policyEvaluator` `ttlMs`. Evaluated against kernel time when a decision arrives; until then an expired proposal stays `pending` and a decision resolves it as `expired` (`BLOCKED / PROPOSAL_EXPIRED`). |
| `status` | `pending → executing → executed | failed | uncertain`, or `rejected | superseded | expired`. |
| `resolvedAt`, `resolvedBy`, `resolutionNote` | Set when the proposal leaves `pending`: kernel time, the deciding principal, and a note. A reject stores the decision `note` (default `'Rejected by human'`); a verified mutation stores the approve `note` (default `'Approved and executed'`); a read-only answer stores `'Read-only action answered'`; supersede, expiry, integrity and failure paths store their diagnostic. |
| `redacted` | `false` while `pending` or `executing`; automatically set to `true` upon entering any terminal state, clearing `args` to `{}` and `beforeSnapshot` to `null` while preserving `proposalDigest` and audit metadata. |

Confirmation is accepted from an authorized owner only when `expectedDigest` equals the stored digest. The kernel recomputes the digest from stored fields before execution; a mismatch is reported as `TAMPERED_PROPOSAL`.

### Approval authority

Every approver acts with the `owner` role and holds scope grants covering the proposal scope:

| Proposal origin | Confirmed by |
|---|---|
| Entity-bound proposal (`beforeSnapshot` present) | That entity's owner (covers owner requests and delegated collaborator/system requests) |
| Creation proposal (`beforeSnapshot` is `null`) initiated by an owner | That requesting owner |
| Creation proposal (`beforeSnapshot` is `null`) initiated by a collaborator or `system` | Any owner whose scope grants cover the proposal scope |
| Any other combination | Returns `APPROVAL_UNAUTHORIZED` |

At confirmation time the kernel also checks that the requester's role is still allowed for the action, the requester's scope grant still covers the scope, and — for entity-bound proposals targeting another owner's entity — an active delegation still authorizes the action.

## Delegation

A `Delegation` grants expiring, scoped, revocable authority from an entity owner to another principal (such as an agent or sensor):

```ts
interface Delegation {
  readonly delegationId: string;
  readonly fromOwnerId: string;
  readonly toPrincipalId: string;
  readonly scopes: readonly string[];
  readonly actions: readonly string[]; // e.g. ["local-todo.todo.rename"], ["observation"], ["observation.notify"]
  readonly issuedAt: string;
  readonly expiresAt: string;
  readonly revokedAt: string | null;
  readonly reason: string;
}
```

- An owner issues a delegation via `delegation.grant` (`COMMIT / DELEGATION_GRANTED`), bounded by the owner's own scope grants (`grantSubsumes`) and a future `expiresAt`. The granting owner may end it at any time via `delegation.revoke` (`COMMIT / DELEGATION_REVOKED`).
- A delegation is active at timestamp `at` when `issuedAt <= at < expiresAt` and either `revokedAt === null` or `at < revokedAt`.
- Action tokens use `${adapterId}.${actionName}` for manifest actions, `observation` for sensor observations reported with `onBehalfOf`, and `observation.notify` for proactive sensor notifications.
- Delegated runs carry `RunRecord.delegationId`, adapters receive `ActionExecutionContext.delegationId`, and owners see runs and permits executed on their behalf under active delegations in `getRunRecords` and `getPermits`.

## ActionPermit

Each approved or auto-allowed mutation issues exactly one permit:

```ts
interface ActionPermit {
  readonly permitId: string;
  readonly proposalId: string | null; // null for direct actions
  readonly principalId: string;
  readonly scope: string;
  readonly adapterId: string;
  readonly actionName: string;
  readonly manifestVersion: string;
  readonly proposalDigest: string;
  readonly epoch: number;
  readonly issuedAt: string;
  readonly expiresAt: string;
  readonly consumedAt: string | null;
}
```

Adapters can call `ctx.verifyPermit()` to confirm the permit belongs to this action. In-process adapters receive the callback; a bridged adapter runs in a separate process and receives only the opaque `permitId`, while the host proxy verifies the permit and enforces single dispatch before sending execution. A proposal that already holds a permit returns `PERMIT_ALREADY_ISSUED`.

## Ledger

The ledger tracks daily budgets and retention policy:

- `maxActionsPerDay` — mutations per principal per UTC day (`ACTION_BUDGET_EXHAUSTED`).
- `maxProactiveNotificationsPerDay` — proactive notifications per principal per UTC day (`INTERRUPTION_BUDGET_EXHAUSTED`).
- `quietHours` — `{ startHour, endHour, utcOffsetMinutes }` or `null` (`QUIET_HOURS`).
- `defaultProposalTtlMs` — default confirmation window.
- `maxRetainedRuns` — retained run records per snapshot (integer in `1..100_000`, default `10_000`).
- `maxRetainedIdempotencyKeys` — retained idempotency records per snapshot (integer in `1..100_000`, default `10_000`), sized independently of the run window.
- Delivered report keys per principal per day (`DUPLICATE_REPORT`).

Counters roll forward monotonically: a new UTC day clears per-principal counters, and an older timestamp keeps the current counters intact.

## Observation

An `observation` event records an external fact about an entity (for example from a sync job or sensor):

- Owner, collaborator and system roles may contribute observations; `observer` is read-only.
- When reporting for another owner, the sensor sets `onBehalfOf: ownerId` and holds an active delegation covering the observation scope and `'observation'` (plus `'observation.notify'` when `proactiveNotify: true`). Proactive budgets and report-key deduplication charge to the delegating owner.
- Versions are monotonic: an older version returns `SILENT / STALE_OBSERVATION`; the same version with identical data returns `SILENT / NO_STATE_CHANGE` for a quiet observation; the same version with different data returns `BLOCKED / VERSION_DATA_CONFLICT`.
- `proactiveNotify: true` goes through the interruption ledger, returning `OBSERVATION_NOTIFIED` or a `SILENT` deferral such as `QUIET_HOURS`. A proactive retry that repeats the current snapshot still reaches the ledger without rewriting the entity, so suppressed report keys stay unused and can be delivered on the next open window.

## Hash-chained run log and archive

Every `RunRecord` carries `prevHash` and `recordHash` (SHA-256 over canonical JSON of the run body plus `prevHash`), linking the audit trail end to end:

- `verifyRunChain(runs, expectedPrevHash?)` recomputes every link and checks the optional anchor (`null` for a full history, or the previous batch's `headHash` for a retained window).
- When appended runs exceed `policy.maxRetainedRuns`, the oldest runs leave the active snapshot as a frozen `ArchivedRunBatch` (`{ trimmedAt, runs, headHash }`) delivered to the configured `RunArchive` sink (`MemoryRunArchive` is included for in-memory use and testing).

## Terminals

Every processed event ends in one of five terminals:

| Terminal | Meaning |
|---|---|
| `SILENT` | Recorded quietly: duplicates, quiet hours, stale observations, cap deferrals, already-revoked delegations |
| `COMMIT` | External state changed or was read successfully, an observation was recorded, or a delegation was granted/revoked |
| `DEFERRED` | A proposal awaits human confirmation |
| `HANDOVER` | Needs a human: adapter failure, verification mismatch, uncertain outcome, budget exhaustion, storage outage |
| `BLOCKED` | The kernel declined before touching external software: validation, permission, delegation, policy or integrity |
