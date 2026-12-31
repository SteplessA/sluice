# Architecture overview

## Purpose

`sluice` is a general-purpose action steward for real-world software. An agent, a timer, a CLI or a chat entry point describes what should happen; the kernel decides how far it may go on its own, when a human confirms, and how the outcome is recorded.

The kernel is intentionally small and general:

- It speaks about **principals, entities, actions, proposals, permits, delegations, budgets, archives and run records**.
- Chat platforms are ears and mouth; external software is hands and feet; language models are translators and advisors.
- Course schedules, calendars, todos and devices all plug in through adapters declared outside the kernel core.

## Dependency direction

```text
Entry points (CLI / Web / timers / sensors / IM bridges)
        │  events with Principal identity
        ▼
Sluice  ──► SnapshotStore (memory or single-file JSON)
   │   ▲        ──► RunArchive (optional hash-linked batch sink)
   │   └── readEntity(): live external truth / execute(): query output
   ▼
CapabilityProvider adapters (local-todo sample, bridged reference adapters, and future calendar / schedule / device adapters)
```

- Core modules import only other core modules and a small allowlisted set of Node built-ins.
- Adapters depend on core types; the core imports core modules only.
- Domain-specific vocabulary lives in plug-in files — the sample adapters in this package and the demos and reference adapters in [`sluice-examples`](https://github.com/SteplessA/sluice-examples); the core stays general.

## Event pipeline

Every `Sluice.ingest(event)` or `Sluice.ingestWithOutput(event)` call runs the same pipeline, serialized through an internal write chain:

1. **Detach and validate the envelope** (`events.ts`). Caller-owned objects become fresh, deep-frozen plain JSON; envelope fields such as `eventId`, `idempotencyKey`, `occurredAt` and `principal` are validated eagerly.
2. **Fingerprint and idempotency** (`fingerprint.ts`, `kernel.ts`). The event payload is hashed. A repeated `(principalId, idempotencyKey)` with the same payload returns `SILENT / DUPLICATE_IDEMPOTENCY_KEY`; the same key with a different payload returns `BLOCKED / IDEMPOTENCY_KEY_CONFLICT`.
3. **Trusted time** (`kernel.ts`). The kernel reads its own clock once per event, rolls the daily ledger forward monotonically and validates event timestamps against kernel time.
4. **Handler dispatch** (`action-handler.ts`, `decision-handler.ts`, `observation-handler.ts`, `delegation.ts`). The handler works on a mutable draft copy of the snapshot.
5. **Commit, trim and archive** (`run-log.ts`, `chain.ts`, `kernel.ts`). A normal outcome bumps `seq`, appends one hash-linked `RunRecord`, trims `runs` to `policy.maxRetainedRuns` and `idempotencyRecords` to `policy.maxRetainedIdempotencyKeys`, saves the snapshot, and flushes any committed `ArchivedRunBatch` to `RunArchive`. An intent-persistence failure discards the draft and returns `HANDOVER / INTENT_PERSISTENCE_FAILED`; an unexpected error during execution transitions any `executing` proposal to redacted `uncertain` and returns `HANDOVER / INTERNAL_ERROR`.
6. **Return** a deep-frozen `RunRecord` (`ingest`) or `{ record, output }` (`ingestWithOutput`). Read-only query outputs reach the caller frozen without being persisted in the run log.

## Request lifecycle

### Direct path

When an action is read-only, or is low-impact, reversible and unlocked:

1. Validate manifest, scope grant, role, strict parameters (including optional fields, bounded arrays and shallow objects) and target entity (`existing` or `create` mode).
2. Read the live entity: `create` mode expects absence (`ENTITY_ALREADY_EXISTS` when present); `existing` mutations expect presence (`ENTITY_NOT_FOUND` when absent). Check scope, ownership or an active owner-granted `Delegation`.
3. Evaluate policy (`policy.ts`), including the manifest confirmation floor.
4. For mutations: reserve one unit of the daily action budget, issue and consume a one-time permit, then persist the intent (write-ahead) before calling the adapter.
5. Execute through the adapter, re-read external truth to verify presence/absence, ownership and version, then commit the hash-linked run record. Read-only actions return their frozen `data` via `ingestWithOutput`.

### Confirmation path

When the manifest requires approval, the action is irreversible or high-impact, or the target is locked:

1. Record a `Proposal` (`redacted: false`) with a before-snapshot, expected entity version, epoch, expiry and full-proposal digest.
2. Return `DEFERRED`. A duplicate request folds into the pending proposal with `PROPOSAL_ALREADY_PENDING`.
3. Later — in the same process or after a restart — an authorized owner submits a `proposal.decision` naming `expectedDigest` (the entity owner for entity-bound proposals, the requesting owner for owner creation proposals, or any owner covering the scope for collaborator/automation creation proposals).
4. The kernel verifies scope access, approval authority, decision value, digest format and match, epoch, expiry, stored digest integrity, manifest version and scope, argument validity and requester authorization.
5. The kernel re-reads the live entity, checks creation absence or existing scope/ownership/version, re-checks active delegation when acting on another owner's entity, and re-runs policy.
6. For mutations: reserve budget, issue and consume a permit, persist the `executing` proposal (write-ahead), execute, verify, redact the resolved proposal payload (`redacted: true`, `args: {}`, `beforeSnapshot: null`), and record `executed`, `failed` or `uncertain`. For read-only proposals: execute directly, redact the proposal and return `output` via `ingestWithOutput`.

## Design principles

| Principle | How the code expresses it |
|---|---|
| External software owns truth | The kernel keeps projections only; every mutation re-reads live state first and verifies after. |
| Humans confirm consequential actions | Proposals persist across restarts; confirmation names the digest the human saw; terminal payloads are redacted once resolved. |
| Explicit expiring delegation | Agents and sensors act for an owner through time-bounded, scoped, revocable delegations recorded on every run. |
| One action, one permit | Permits are bound to proposal, principal, scope, action, manifest version, digest, epoch and validity window. |
| Effects follow durable intent | The permit and `executing` status are saved before the adapter is invoked; interrupted runs recover as redacted `uncertain` handovers. |
| Bounded, tamper-evident audit | Every event produces a hash-linked run record in a closed five-terminal set; aged-out batches move to a pluggable `RunArchive` with end-to-end verification. |
| Welcome to extend | New software plugs in through `CapabilityProvider`; new entry points emit events; external archives implement `RunArchive`. |
