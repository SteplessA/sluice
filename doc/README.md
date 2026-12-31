# sluice documentation

Development documentation is written in English for precision. Chinese developer documentation is collected under [`zh/`](zh/README.md), organized by topic.

## Architecture

| Document | What it covers |
|---|---|
| [architecture/overview.md](architecture/overview.md) | Kernel purpose, dependency direction, event pipeline, archive seam, design philosophy |
| [architecture/concepts.md](architecture/concepts.md) | Principals, delegations, manifests, proposals, permits, ledger, observations, hash-chained runs, terminals |
| [architecture/persistence.md](architecture/persistence.md) | Schema v3 snapshots, stores, write-ahead intent, recovery, redaction, retention window and archive chain |
| [architecture/external-adapter-protocol.md](architecture/external-adapter-protocol.md) | Cross-process adapter wire contract: stdio NDJSON framing, registration, handshake, operations, permit authority, version guarantees, timeouts, restart behavior, contract test surface |

## Guides

| Document | What it covers |
|---|---|
| [guides/quick-start.md](guides/quick-start.md) | Install, verify, build and embed the kernel |
| [guides/adapter-guide.md](guides/adapter-guide.md) | Writing an external software adapter and its action manifests |
| [Demo walkthrough](https://github.com/SteplessA/sluice-examples/blob/main/doc/guides/demo-walkthrough.md) | Reading the CLI walkthrough output line by line (in `sluice-examples`) |

Demos, host entry points, the CLI, the Web console and bridged reference adapters live in [`sluice-examples`](https://github.com/SteplessA/sluice-examples).

## Reference

| Document | What it covers |
|---|---|
| [reference/events.md](reference/events.md) | All five event shapes, `ingestWithOutput`, validation rules, idempotency and `RunRecord` |
| [reference/result-codes.md](reference/result-codes.md) | Terminals, codes, summaries and the situations that produce them |
| [reference/architecture-invariants.md](reference/architecture-invariants.md) | Invariants checked by the architecture guard test suite |

## Product

- [`../CONSTITUTION.md`](../CONSTITUTION.md) — one-page product constitution
- [`../README.md`](../README.md) — project overview and file map
