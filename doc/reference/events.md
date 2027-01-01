# Events reference

Every input to `Sluice.ingest(event)` or `Sluice.ingestWithOutput(event)` is a `KernelEvent` composed of a shared envelope and a kind-specific body. `ingest` resolves to the `RunRecord`; `ingestWithOutput` resolves to `{ record, output }`, returning frozen plain-JSON query data for direct or approved read-only actions (`null` otherwise) without persisting query output in `RunRecord`.

## Shared envelope

| Field | Type | Validation |
|---|---|---|
| `kind` | `'action.request' \| 'proposal.decision' \| 'observation' \| 'delegation.grant' \| 'delegation.revoke'` | Other kinds are recorded as `BLOCKED / UNKNOWN_EVENT_KIND` |
| `eventId` | safe identifier | Required; identifies the event for the audit trail |
| `idempotencyKey` | safe identifier | Required; paired with `principal.id` |
| `occurredAt` | canonical UTC timestamp (`YYYY-MM-DDTHH:mm:ss.sssZ`) | Required; later than kernel time + 5 minutes returns `BLOCKED / INVALID_EVENT_TIME` |
| `source` | non-empty string | Required; names the entry point (e.g. `cli`, `timer`, `sensor`, `im-bridge`) |
| `principal` | `{ id, role, scopes }` | Required; validated eagerly |

Before processing, the kernel detaches the caller's object into a fresh deep-frozen plain-JSON copy. Envelope problems reject the `ingest` / `ingestWithOutput` promise with a `TypeError` or `Error`; payload-level problems become explicit run records.

## `action.request`

```ts
{
  kind: 'action.request';
  ...
  adapterId: string;          // registered adapter
  actionName: string;         // manifest action name
  args: Record<string, unknown>; // strict manifest parameters (scalars, optional, bounded arrays/shallow objects)
  reason?: string;            // shown to the human in the proposal
  supersedePending?: boolean; // true when this instruction replaces earlier pending ones
}
```

- Unknown `adapterId` / `actionName` → `BLOCKED / UNKNOWN_ACTION`.
- Scope grant check → `BLOCKED / SCOPE_DENIED`; role check → `BLOCKED / ROLE_DENIED`.
- `args` passes strict manifest validation, returning `BLOCKED` with one of `INVALID_ARGS`, `RESERVED_ARG_KEY`, `UNEXPECTED_ARG`, `MISSING_ARG`, `INVALID_ARG_TYPE`, `ARG_OUT_OF_RANGE`, `ARG_NOT_IN_ENUM`, `INVALID_TARGET_ID`.
- The target entity is read live:
  - When `targetEntity.mode === 'create'`: an already-present entity returns `BLOCKED / ENTITY_ALREADY_EXISTS`.
  - When targeting an existing entity (`mode` omitted or `'existing'`): absent target for a mutation → `BLOCKED / ENTITY_NOT_FOUND`; entity scope differing from the manifest scope or uncovered by the principal's grants → `BLOCKED / SCOPE_DENIED`; wrong owner without an active delegation → `BLOCKED / ENTITY_OWNER_MISMATCH`; read errors → `HANDOVER / UPSTREAM_READ_FAILED` or `UPSTREAM_READ_INVALID`.
  - When a non-owner holds an active delegation covering the scope and `${adapterId}.${actionName}`, the run carries `delegationId` and the adapter receives `ActionExecutionContext.delegationId`.
- `supersedePending: true` bumps the `(principal, scope)` epoch and supersedes older pending proposals from the same principal in that scope, only after the request itself passes validation and policy.
- Policy outcome `deny` → `BLOCKED` with the evaluator's code. `require_approval` → `DEFERRED` with a new proposal, or `DEFERRED / PROPOSAL_ALREADY_PENDING` when an identical proposal is already pending (an expired proposal stays pending until a decision resolves it, so it can still absorb a duplicate request).
- Direct mutations reserve budget, issue and consume a permit, persist intent, execute and verify. Direct read-only queries return their frozen data in `ingestWithOutput(event).output`.

## `proposal.decision`

```ts
{
  kind: 'proposal.decision';
  ...
  proposalId: string;
  decision: 'approve' | 'reject';
  expectedDigest?: string; // required for approve: the 64-hex digest shown with the proposal
  note?: string;
}
```

`note` is a body field of this event, not part of the shared envelope. On `reject` it becomes the `PROPOSAL_REJECTED` summary and the proposal's `resolutionNote`. On `approve` it becomes the proposal's `resolutionNote` when the mutation executes and verifies (`'Approved and executed'` when omitted). Read-only approvals record `'Read-only action answered'`, and every other outcome records its own diagnostic `resolutionNote`.

Processing order for a decision:

1. Proposal exists (`BLOCKED / PROPOSAL_NOT_FOUND`), approver scope covers proposal scope (`SCOPE_DENIED`), approval authority holds (`APPROVAL_UNAUTHORIZED`).
2. Proposal is pending; otherwise `PROPOSAL_ALREADY_RESOLVED` (with `HANDOVER` for `executing` / `uncertain`) or `STALE_EPOCH` (superseded).
3. Decision value is `approve` or `reject` (`INVALID_DECISION`); timestamp is within kernel-time skew (`INVALID_EVENT_TIME`).
4. `reject` → `BLOCKED / PROPOSAL_REJECTED` with `note` (or `'Proposal rejected by human'`) as the summary; the proposal becomes redacted `rejected` with the decision `note` (or `'Rejected by human'`) as `resolutionNote`, and external software is untouched.
5. For `approve`: `expectedDigest` present (`MISSING_CONFIRMATION_DIGEST`), 64 lowercase hex characters (`INVALID_CONFIRMATION_DIGEST`).
6. Epoch matches current (`STALE_EPOCH`); not expired against kernel time (`PROPOSAL_EXPIRED`). Expiry is evaluated when a decision arrives: until then an expired proposal stays `pending` (see `expiresAt` in [`../architecture/concepts.md`](../architecture/concepts.md)).
7. Stored digest recomputed from proposal fields matches (`TAMPERED_PROPOSAL`, status becomes redacted `failed`) and equals `expectedDigest` (`DIGEST_MISMATCH`, proposal stays pending).
8. Manifest still registered (`UNKNOWN_ACTION`); manifest version and default scope unchanged (`MANIFEST_VERSION_CHANGED` / `MANIFEST_SCOPE_CHANGED`, proposal superseded).
9. Arguments re-validate; target reference re-derives identically (`TAMPERED_PROPOSAL`); requester role and scope still authorize (`ROLE_DENIED`).
10. Live entity read as the requester: errors → `HANDOVER`; creation target already present → `ENTITY_ALREADY_EXISTS` (superseded); existing target scope or owner mismatch → `BLOCKED` (`SCOPE_DENIED`, `ENTITY_OWNER_MISMATCH`); for mutating proposals, a version mismatch → `BLOCKED / STALE_ENTITY_VERSION` (superseded), while read-only proposals answer from the current live state; absent target → `TARGET_DELETED` (superseded) or `ENTITY_NOT_FOUND`. For non-owner requesters on another owner's entity, an active delegation is re-verified.
11. No permit already issued for this proposal (`PERMIT_ALREADY_ISSUED`).
12. Policy re-evaluated for the requester: `deny` → `BLOCKED` with the evaluator's code; `require_approval` when the manifest floor does not apply → `APPROVAL_INSUFFICIENT`.
13. Read-only proposals execute directly (`COMMIT / PROPOSAL_EXECUTED`, no permit or budget, returning `output` via `ingestWithOutput`); the proposal becomes redacted `executed` with `resolutionNote` `'Read-only action answered'`.
14. Mutations: budget, permit, `executing` status, write-ahead persistence, execution, verification, and automatic redaction upon terminal status (`executed`, `failed`, `uncertain`). Outcomes: `COMMIT / PROPOSAL_EXECUTED`, `HANDOVER / VERIFICATION_FAILED`, adapter error codes, `HANDOVER / INTENT_PERSISTENCE_FAILED`. A verified mutation stores the approve `note` as `resolutionNote` (default `'Approved and executed'`); in-progress, failed, uncertain and verification-flagged proposals record a diagnostic `resolutionNote` instead.

## `observation`

```ts
{
  kind: 'observation';
  ...
  ref: EntityRef;
  observedVersion: number;   // non-negative integer
  ownerId: string;           // equals principal.id, or matches onBehalfOf for a delegated sensor
  scope: string;
  data: Record<string, unknown>;
  evidenceId: string;        // non-empty; names where the fact came from
  onBehalfOf?: string;       // entity owner when a delegated sensor reports on their behalf
  proactiveNotify?: boolean;
  reportKey?: string;        // deduplicates delivered reports within a day
}
```

- Roles `owner`, `collaborator`, `system` contribute observations; `observer` returns `BLOCKED / ROLE_DENIED`.
- Malformed fields → `BLOCKED / INVALID_OBSERVATION`, `INVALID_OBSERVATION_DATA`, `INVALID_VERSION`, `MISSING_EVIDENCE`.
- Ownership and delegation: reporting for another owner requires `onBehalfOf === ownerId` and an active delegation covering the scope and `'observation'` (plus `'observation.notify'` when `proactiveNotify: true`); otherwise `ENTITY_OWNER_MISMATCH`. Changing the owner or scope of an existing entity → `ENTITY_OWNERSHIP_CONFLICT`.
- Version rules: older → `SILENT / STALE_OBSERVATION`; equal with same data → `SILENT / NO_STATE_CHANGE` for a quiet observation; equal with different data → `BLOCKED / VERSION_DATA_CONFLICT`; newer → recorded.
- With `proactiveNotify`: charged to `ownerId`'s interruption ledger. `COMMIT / OBSERVATION_NOTIFIED` when the window allows it; otherwise `SILENT` with `QUIET_HOURS`, `DUPLICATE_REPORT` or `INTERRUPTION_BUDGET_EXHAUSTED`. The observation is still recorded in every case, and a proactive retry of the unchanged snapshot is evaluated by the same gate without rewriting the entity.

## `delegation.grant`

```ts
{
  kind: 'delegation.grant';
  ...
  toPrincipalId: string;     // recipient principal (distinct from principal.id)
  scopes: readonly string[]; // 1..64 scope grants bounded by the granting owner's own grants
  actions: readonly string[]; // 1..64 action tokens, e.g. "local-todo.todo.rename", "observation", "observation.notify"
  expiresAt: string;         // canonical UTC timestamp strictly after kernel time
  reason?: string;           // non-empty string when provided
}
```

- Requires `principal.role === 'owner'` (`BLOCKED / ROLE_DENIED`).
- Delegated scopes must stay within the owner's own scope grants (`BLOCKED / SCOPE_DENIED`).
- Malformed recipient, self-delegation, invalid scope/action tokens, non-future `expiresAt` or blank `reason` → `BLOCKED / INVALID_DELEGATION`.
- Success → `COMMIT / DELEGATION_GRANTED` carrying the kernel-minted `delegationId` (`dlg_` followed by a UUID); the grant event supplies no identifier of its own.

## `delegation.revoke`

```ts
{
  kind: 'delegation.revoke';
  ...
  delegationId: string;      // delegation granted by principal.id
  note?: string;
}
```

- Unknown `delegationId` → `BLOCKED / DELEGATION_NOT_FOUND`.
- Only the granting owner (`role === 'owner' && id === fromOwnerId`) may revoke → otherwise `BLOCKED / APPROVAL_UNAUTHORIZED`.
- Already revoked → `SILENT / DELEGATION_ALREADY_REVOKED`.
- Success → `COMMIT / DELEGATION_REVOKED` with `revokedAt` set to kernel time.
- `note` is validated as a string and included in the event's idempotency fingerprint; revocation records `revokedAt` on the delegation.

## Idempotency

| Situation | Result |
|---|---|
| Same `(principalId, idempotencyKey)`, same payload | `SILENT / DUPLICATE_IDEMPOTENCY_KEY` |
| Same `(principalId, idempotencyKey)`, different payload | `BLOCKED / IDEMPOTENCY_KEY_CONFLICT` |
| Concurrent ingests | Serialized through the kernel write chain; run records receive consecutive `seq` values |

## RunRecord

```ts
interface RunRecord {
  readonly seq: number;
  readonly runId: string;
  readonly eventId: string;
  readonly idempotencyKey: string;
  readonly occurredAt: string;
  readonly source: string;
  readonly principalId: string;
  readonly scope: string;
  readonly terminal: 'SILENT' | 'COMMIT' | 'DEFERRED' | 'HANDOVER' | 'BLOCKED';
  readonly code: string;
  readonly summary: string;
  readonly proposalId: string | null;
  readonly permitId: string | null;
  readonly delegationId: string | null;
  readonly entityRef: EntityRef | null;
  readonly beforeVersion: number | null;
  readonly afterVersion: number | null;
  readonly verification: VerificationResult | null;
  readonly evidenceIds: readonly string[];
  readonly prevHash: string | null;
  readonly recordHash: string;
}
```
