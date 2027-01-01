# Sluice Product Constitution (One Page)

> **Vision**: a real-world action steward engine that stands independent of chat software and business domains. Chat windows serve as ears and mouth; external software (schedules, calendars, todos, devices, services) serves as external hands and feet; large language models serve as translators and advisors.

## 1. Dependency Direction

```text
External Entry Points (CLI / Web / Timers / Sensors / future IM)
          │  unified into events carrying explicit Principal identity
          ▼
     Sluice (projections, permissions, delegations, cross-restart approvals, one-time permits, budgets, hash-chained audit)
          ▲                              │
          │  read latest state / return    │  invoke actions with one-time permits
          │  query output                  ▼
External Software Adapters (local todo / schedules / calendars / devices / services)
```

- **Domain-agnostic and channel-agnostic core**: the kernel speaks general concepts only (principal, entity, action, proposal, permit, delegation, budget, archive, run record). Domain and channel plug-ins sit alongside the core, and `tests/architecture_guards.test.ts` checks this boundary automatically.
- **External software owns the truth**: the kernel keeps read-only projection snapshots and version numbers. Before applying any change it re-reads the live entity and checks the expected version (or absence when creating), so fresh external edits stay authoritative and the kernel always works from current reality.
- **The model is a translator and advisor**: the kernel runs fully on its own. When an LLM is attached as a planner, it reads frozen snapshots, receives query results from `ingestWithOutput`, and submits proposals; approvals, delegations, permits and execution remain kernel responsibilities.

## 2. Core Concepts

1. **Principal**: every input declares who initiated it, their role (`owner | collaborator | observer | system`) and their scope grants, keeping users separated and approvals clear.
2. **Delegation**: an owner may grant expiring, scoped, revocable authority (`delegation.grant` / `delegation.revoke`) so agents and sensors act explicitly on the owner's behalf within named actions and time windows.
3. **EntitySnapshot**: a read-only snapshot of a real object owned by external software (`adapterId + entityType + entityId + version + ownerId + scope + data + observedAt`).
4. **ActionManifest**: each adapter declares the actions it supports, their strict parameter schema (scalars, optional fields, bounded scalar arrays and shallow objects), target mode (`existing` or `create`), reversibility, impact level, verification mode and confirmation requirement.
5. **Proposal**: confirmation-required actions persist atomically with a full-proposal digest, expected entity version, epoch, expiry and before-snapshot. Proposals survive process restarts and stay available for confirmation or rejection. A duplicate request folds into the existing pending proposal (`PROPOSAL_ALREADY_PENDING`), and terminal proposals redact their payload (`args` and `beforeSnapshot`) while retaining audit metadata and digest.
6. **ActionPermit**: issued for each approved or auto-allowed mutation and bound to proposal ID, principal, scope, action, manifest version, digest, epoch, issue time and expiry. Each permit authorizes one execution and records its consumption time.
7. **Closed Terminals and Verifiable Audit Trail (`RunRecord`)**: every processed event ends in exactly one of five terminals — `SILENT | COMMIT | DEFERRED | HANDOVER | BLOCKED` — linked into a SHA-256 hash chain (`prevHash`, `recordHash`). Active snapshots keep a bounded retention window (`maxRetainedRuns`), handing aged-out batches to a pluggable `RunArchive` seam verifiable with `verifyRunChain`.

## 3. Core Architectural Principles

1. **Working paths first**: every module plugs directly into the main loop and has end-to-end tests, keeping the codebase lean and purposeful.
2. **Symmetric rigor on both ends**: declared action arguments reject undeclared fields and reserved keys with explicit `BLOCKED` records, malformed event envelopes are rejected before ingest, and persisted schema v3 snapshots pass deep validation on load. Corruption surfaces as `StorageCorruptionError` so recovery stays visible and intentional.
3. **Immutable by default**: everything returned to callers or handed to adapters is a deep-frozen copy, so kernel state stays consistent regardless of external mutations.
4. **Durability before effects**: write-ahead intent persistence records the permit and `executing` status before external effects begin. A crash between intent and outcome recovers cleanly on restart as a redacted `uncertain` proposal surfaced via `HANDOVER`, while the consumed permit keeps execution single-shot.
5. **Compact modules**: each core source file stays within a clear line budget, keeping responsibilities focused and readable.
6. **Welcoming extension surface**: new external software, entry points, archives, channels and LLM planners connect through adapters, archive sinks and events while the kernel core stays stable.

## 4. Capabilities and Roadmap

- **Core kernel**: read-only query output, entity creation, rich parameter schemas, expiring delegations for sensors and agents, hash-chained bounded audit logs with an archive seam, proposal redaction, and the cross-restart approval loop.
- **Local hosts and entry points** (maintained in [`sluice-examples`](https://github.com/SteplessA/sluice-examples)): a local in-process host with sample adapters (course schedule and local todo), a CLI, a loopback Web console, and a delegated timer runner.
- **Cross-process adapters** (maintained in [`sluice-examples`](https://github.com/SteplessA/sluice-examples)): a real adapter bridge over bounded stdio NDJSON with a host-side `CapabilityProvider` proxy, two contrasting reference adapters (a bridged course schedule and an unrelated expense ledger), and generic manifest-driven CLI, Web and Timer entry points built on the same kernel.
- **Roadmap**: attach an LLM as translator and planner with upfront budgets, cross-turn circuit handling, and echo-aware proactive gating; then connect Web, mobile and IM entry points while the kernel core stays unchanged.
