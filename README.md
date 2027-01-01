# sluice

A lean, zero-runtime-dependency, AGPL-3.0-only licensed **real-world action kernel**. It is decoupled from chat platforms and business domains, connecting agents, sensors and automation to external software through small capability adapters.

> Development documentation is written in English for precision. Chinese developer documentation lives under [`doc/zh/`](doc/zh/README.md), organized by category.

## Quick start

```bash
pnpm install
pnpm verify       # typecheck -> test typecheck -> build -> full test suite
```

Demos, host entry points (CLI, loopback Web console, timers), the adapter bridge and reference adapters live in [`sluice-examples`](https://github.com/SteplessA/sluice-examples), built on this package.

## How it works

1. An entry point (CLI, timer, web, sensor, future IM) submits an event carrying an explicit `Principal` via `ingest(event)` or `ingestWithOutput(event)`.
2. `Sluice` validates the action manifest, scope grant, role, strict parameters (scalars, optional fields, bounded scalar arrays and shallow plain objects), entity target mode (`existing` or `create`), and live ownership or an active owner-granted `Delegation`.
3. Read-only actions answer directly and return frozen query payloads through `ingestWithOutput(event)` while keeping payloads out of persisted `RunRecord` rows. Low-impact reversible actions run with a one-time permit, write-ahead intent persistence and post-execution verification.
4. High-impact, irreversible, locked-target or approval-required actions persist a `Proposal` atomically. The proposal carries a full-proposal digest (SHA-256, or HMAC-SHA256 when an `integrityKey` is configured), the expected entity version, the epoch, the validity window and a before-snapshot, so it survives process restarts.
5. After any restart, an authorized owner confirms or rejects the proposal. Confirmation names the digest shown for that proposal; the kernel re-reads live external state, compares version and digest, re-runs policy, issues a one-time `ActionPermit`, executes through the adapter and verifies the resulting state. Once a proposal reaches any terminal state, its confirmation payload (`args` and `beforeSnapshot`) is redacted while its audit metadata and digest remain intact.
6. Every processed event appends one hash-linked `RunRecord` (`prevHash`, `recordHash`) ending in one of five closed terminals: `SILENT | COMMIT | DEFERRED | HANDOVER | BLOCKED`. Runs and idempotency records stay within configurable retention windows (`maxRetainedRuns`, `maxRetainedIdempotencyKeys`), and aged-out runs hand off to a pluggable `RunArchive` as verifiable hash-linked batches (`verifyRunChain`).

## Documentation

- [`CONSTITUTION.md`](CONSTITUTION.md) — one-page product constitution
- [`CONTRIBUTING.md`](CONTRIBUTING.md) — contribution workflow and engineering checks
- [`SECURITY.md`](SECURITY.md) — security model and vulnerability reporting
- [`doc/README.md`](doc/README.md) — English documentation index (architecture, guides, reference)
- [`doc/zh/README.md`](doc/zh/README.md) — 中文文档索引（按主题分类）
- [`sluice-examples`](https://github.com/SteplessA/sluice-examples) — demos, host entry points, CLI, Web console and bridged reference adapters

## File map

| Path | Responsibility |
|---|---|
| `LICENSE` | GNU Affero General Public License v3.0 (AGPL-3.0-only) |
| `CONSTITUTION.md` | One-page product constitution and core architectural principles |
| `CONTRIBUTING.md` | Contribution workflow, coding boundaries and verification checks |
| `SECURITY.md` | Threat model, security guarantees and disclosure guidance |
| `doc/README.md` | English documentation index |
| `doc/zh/README.md` | Chinese documentation index |
| `src/ir.ts` | Public value types, closed five terminals, shared re-exports |
| `src/values.ts` | Canonical JSON, entity and scope validation, deep-freeze and detach helpers |
| `src/sha256.ts` | Pure TypeScript SHA-256 and HMAC-SHA256 (zero runtime dependencies) |
| `src/fingerprint.ts` | Full-proposal digest and event payload fingerprint |
| `src/param-spec.ts` | Manifest parameter schema checks for scalars, bounded arrays and shallow objects |
| `src/manifest.ts` | Action manifest contract (including `create` mode), argument validation, adapter registry |
| `src/ledger.ts` | Daily action budget, quiet hours, proactive notification ledger, retention policy |
| `src/policy.ts` | Default least-privilege policy evaluator and safe policy invocation |
| `src/runtime.ts` | Shared runtime view, scope access check, `IngestResult` and run result helper |
| `src/events.ts` | Event detachment and envelope validation at ingest entry |
| `src/delegation.ts` | Expiring owner-granted delegations (`delegation.grant`, `delegation.revoke`) and lookup helpers |
| `src/chain.ts` | Audit hash-chain linking (`hashRunChain`, `verifyRunChain`) and `RunArchive` / `MemoryRunArchive` |
| `src/run-log.ts` | Hash-linked run record construction, retention trimming and delegation visibility |
| `src/execution.ts` | One-time permit issuance/consumption, proposal redaction, error containment, verification |
| `src/live-read.ts` | Live entity reads, execution context (with `delegationId`), failure reconciliation helper |
| `src/authority.ts` | Approval authority rules (entity-bound and creation), proposal integrity, requester re-authorization |
| `src/action-handler.ts` | Handles `action.request`: direct execution (including creation and read-only output) or proposal creation |
| `src/decision-handler.ts` | Handles `proposal.decision`: approve or reject across restarts with delegation and creation checks |
| `src/execution-approval.ts` | Approved read-only and mutation execution with write-ahead intent persistence |
| `src/observation-handler.ts` | Handles `observation`: external facts, delegated sensors (`onBehalfOf`), version rules, proactive gating |
| `src/snapshot-checks.ts` | Per-collection validation helpers for entities, proposals, permits, runs and ledger |
| `src/snapshot.ts` | Schema v3 snapshot model, deep validation, startup recovery (`recoverExecutingProposals`), error types |
| `src/store.ts` | In-memory store and crash-safe single-file JSON store (lease lock + revision + tmp + fsync + rename) |
| `src/file-io.ts` | Shared file primitives for file-backed stores: cross-process lease lock directory, legacy `.lock` compatibility, rename retry and directory fsync |
| `src/kernel.ts` | `Sluice`: serialized `ingest` / `ingestWithOutput`, two-phase persistence, archive flushing, read views |
| `src/index.ts` | Public barrel exports |
| `src/adapters/file_store.ts` | Versioned JSON record file with strict compare-and-swap and the shared lease lock for file-backed sample adapters |
| `src/adapters/reminder_window.ts` | Reminder window key helpers for time-windowed sample adapters |
| `src/adapters/todo_adapter.ts` | Sample external software plug-in (local todo, including `todo.create` and `todo.list`) |
| `tests/architecture_guards.test.ts` | Architecture invariants: vocabulary, dependency direction, Node allowlist, terminals, line budget, zero runtime dependencies, package self-containment |
| `tests/kernel_loop.test.ts` | End-to-end loop and boundary tests across events, approvals, storage and policy |
| `tests/hardening.test.ts` | Hardening contracts: write-ahead persistence, crash recovery, policy and authority edges, HMAC integrity, store ordering |
| `tests/p0_contracts.test.ts` | Foundation contracts: parameter schemas, entity creation, delegations, retention/archive/hash chain, proposal redaction and recovery |
| `tests/todo_adapter_phase2.test.ts` | Sample adapter behaviour: locking, approval awareness and record validation |
| `tests/file_store.test.ts` | Versioned record file: strict compare-and-swap, corruption detection, write-failure protection, and the shared lease lock (contender waiting, stale takeover, commit re-check, renewal) |
| `tests/reminder_window.test.ts` | Reminder window key syntax and window phase parsing |
| `sluice-examples` | Demos, host entry points, CLI, Web console, adapter bridge and bridged reference adapters |
