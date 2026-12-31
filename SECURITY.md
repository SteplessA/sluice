# Security policy

## Supported versions

The latest published `0.1.x` line receives security fixes.

## Reporting a vulnerability

Please report security issues privately through GitHub's private vulnerability reporting for this repository, or by contacting the maintainers directly. Include:

- the affected version or commit;
- the event or snapshot shape that reproduces the issue;
- the expected authorization, approval or persistence guarantee and the observed behavior;
- any suggested remediation.

Maintainers acknowledge reports and work with reporters on a coordinated disclosure timeline. Please give the project a reasonable window to release a fix before publishing details.

## Security model

- Every event declares a `Principal` with an explicit role and scope grants.
- Mutating actions require a verified `ActionPermit`, write-ahead intent persistence and post-execution verification against live external state.
- Approval-required actions persist a `Proposal` bound to a full-proposal digest (SHA-256 or HMAC-SHA256 with an optional `integrityKey`), an expected entity version, an epoch and an expiry window.
- Snapshot files are validated deeply on load; corruption surfaces as `StorageCorruptionError` and leaves the stored file intact.
- External adapters own the truth; the kernel keeps projections and enforces scope, ownership and budget boundaries.

Operators running the kernel with an `integrityKey` should keep that key outside the snapshot file and rotate it with care, since it binds persisted proposal digests.

The run hash chain is unkeyed SHA-256, so it reveals edits only against an anchor the writer cannot rewrite. The default local host in [`sluice-examples`](https://github.com/SteplessA/sluice-examples) keeps its run archive and generated `integrity.key` in the same data directory as the snapshot; to anchor runs off-host or under an external signature, implement `RunArchive` and pass it as `SluiceOptions.archive`. See [External anchoring](doc/architecture/persistence.md#external-anchoring).

## Local host disclosures

Local hosts, the CLI and the Web console are not part of this package; they live in [`sluice-examples`](https://github.com/SteplessA/sluice-examples). The disclosures for that local host — the single-operator Web token, the generated integrity key and the persistence boundary — are documented in the `sluice-examples` README.
