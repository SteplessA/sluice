# Persistence, integrity and recovery

## Snapshot model

The kernel keeps one mutable snapshot (`KernelSnapshot`, schema version 3):

```ts
interface KernelSnapshot {
  readonly schemaVersion: 3;
  revision: number;                 // increases by exactly one per committed save
  seq: number;                      // run record sequence
  epochs: Record<string, number>;   // "<principalId>::<scope>" -> epoch
  entities: Record<string, EntitySnapshot>; // "<adapterId>::<entityType>::<entityId>"
  proposals: Proposal[];
  permits: ActionPermit[];
  delegations: Delegation[];        // owner-granted expiring delegations
  runs: RunRecord[];                // bounded by policy.maxRetainedRuns (ceiling MAX_SNAPSHOT_RUNS = 100_000)
  idempotencyRecords: IdempotencyRecord[];
  ledger: LedgerCounters;
}
```

`validateSnapshot` validates every collection deeply on load: safe identifiers, timestamps, scopes, enum values, digest formats, delegation row invariants (distinct owner and recipient, valid scope grants and action IDs, `expiresAt > issuedAt`, unique `delegationId`), proposal redaction invariants, run hash formats (`prevHash` null or 64-hex, `recordHash` 64-hex), unique idempotency pairs, entity key alignment and ledger shape. Any failure is reported as `StorageCorruptionError`.

## Stores

| Store | Behaviour |
|---|---|
| `MemorySnapshotStore` | Keeps one validated snapshot in memory; returns a fresh copy on every load. |
| `SingleFileJsonStore` | Crash-safe JSON file store for the kernel snapshot. |
| `JsonRecordFile` (`adapters/file_store.ts`) | Revision-checked JSON record file for file-backed sample adapters, with the same lease lock and atomic replacement. |

`SingleFileJsonStore` provides:

1. **In-process queueing** — writes run one at a time.
2. **Lease lock directory** (`<file>.lock.d/<n>.<token>/`, created with exclusive `mkdir`) — shared by `SingleFileJsonStore` and `JsonRecordFile` through the same lock implementation (`src/file-io.ts`). Each writer owns a token-named slot directory, renews it while writing, and re-checks ownership before the commit rename; the next generation is chosen after any stale slots, so writers taking over together land on the same generation and settle the claim by verification: a claim holds only while its slot and no other slot is fresh; stale slots are removed only by a verified holder and the takeover stops with `StorageConflictError` if a stale slot cannot be cleared, and release removes only the writer's own slot. Renewal timestamps the slot before the ownership check, briefly waits for a contender's transient slot to clear, and stops for good once the claim is lost. A fresh legacy `<file>.lock` is honoured when a writer enters the lock and again at the pre-commit check; a legacy writer that runs its whole read-and-commit inside that window is outside the lease's protection, so legacy and lease writers are not meant to share one snapshot file. Locks expire after 30 s, the wait budget is 3 s. A generation cap rejects new claims once slot generations are exhausted. Bounded scheduling remains necessary: a host suspended longer than 30 s before the commit rename can be superseded, so the lease does not provide an absolute fencing guarantee against that pause, and a writer that stops between creating its slot and releasing it leaves a fresh slot that other writers wait out until it expires.
3. **Revision ordering** — the incoming snapshot advances exactly one revision ahead of disk; a stale writer receives `StorageConflictError`.
4. **Atomic replacement** — write to a temporary file, `fsync` it, rename over the target (retrying transient Windows sharing locks, then reporting `StorageConflictError` while the previous snapshot stays in place), clean up the temp file on error, and best-effort `fsync` the directory.

A corrupt snapshot stays untouched on disk: loading raises `StorageCorruptionError` with the file preserved, so recovery stays visible and intentional.

## Two-phase persistence and recovery

Mutations follow a write-ahead sequence:

1. The handler prepares the draft: budget charge, permit, and for approved actions the proposal status `executing`.
2. `persistIntent(draft)` validates the draft, bumps `revision` and saves it. On success the kernel adopts the persisted snapshot as its current view and flushes any committed archive batches up to that revision.
3. The adapter executes the action.
4. The final save appends the hash-linked run record and the resolved proposal status, then flushes committed archive batches.

Outcomes of a storage outage or interruption:

| Failure point | Kernel behaviour |
|---|---|
| Intent save fails (`INTENT_PERSISTENCE_FAILED`) | Draft is discarded, external software stays untouched, and the response is `HANDOVER / INTENT_PERSISTENCE_FAILED`. A later retry starts from the last committed snapshot. |
| Final save fails | `ingest` rejects with `StorageWriteError` and discards any uncommitted archive batch for that revision. On restart, `recoverExecutingProposals` transitions any persisted `executing` proposal into a redacted `uncertain` record, so any later confirmation returns `HANDOVER / PROPOSAL_ALREADY_RESOLVED` (status `uncertain`) while the consumed permit keeps execution single-shot. |
| Unexpected error during execution | Error containment transitions any `executing` proposal to redacted `uncertain` and returns `HANDOVER / INTERNAL_ERROR` with the proposal and entity reference. |

## Proposal payload redaction

Proposals hold confirmation details (`args` and `beforeSnapshot`) only while active:

- While `pending` or `executing`, `redacted` is `false` so confirmation can display context and check optimistic-lock state.
- Upon reaching any terminal state (`executed`, `rejected`, `expired`, `superseded`, `failed`, `uncertain`), `replaceProposal` automatically sets `redacted: true`, `args: {}` and `beforeSnapshot: null`.
- Audit fields (`id`, `principalId`, `adapterId`, `actionName`, `targetRef`, `proposalDigest`, `resolvedAt`, `resolvedBy`, `resolutionNote`) stay intact for traceability, and `validateSnapshot` enforces both sides of this invariant on load.

## Retention window, archive seam and hash chain

Active snapshots stay bounded while preserving end-to-end audit verifiability:

- `LedgerPolicy.maxRetainedRuns` (integer in `1..100_000`, default `10_000`) caps `runs` inside the snapshot; `LedgerPolicy.maxRetainedIdempotencyKeys` (same range and default) caps `idempotencyRecords` independently.
- Each `RunRecord` stores `prevHash` and `recordHash` (`sha256Canonical` over the run body plus `prevHash`). `verifyRunChain(runs, expectedPrevHash?)` validates every link and optionally anchors the first retained record to `null` (complete log) or to the newest archived batch's `headHash`.
- When runs age out of the retention window, `trimRetention` produces a frozen `ArchivedRunBatch` (`{ trimmedAt, runs, headHash }`). The kernel queues the batch with the draft's next `revision` and flushes it to `SluiceOptions.archive.append(batch)` only after the snapshot save commits.
- If an archive append throws, the batch stays at the head of the queue and retries in order on the next committed write. `MemoryRunArchive` provides a frozen in-memory implementation exposing `listBatches()` and `listRuns()`.

## External anchoring

The default local host wiring lives in `sluice-examples`: `FileRunArchive` stores archived batches next to the snapshot, and when `SLUICE_INTEGRITY_KEY` is unset the host generates `<dataDir>/integrity.key`. Snapshot, archive and key therefore share one data-directory trust domain. That setup guards against accidental corruption and casual edits; tamper evidence against a host-level compromise comes from anchoring the chain outside that domain.

Two distinct protections are involved:

- `integrityKey` keys the HMAC-SHA256 proposal digest (`computeProposalDigest`), binding confirmation details to a secret. Keep it outside the data directory, for example in a protected environment variable, so that rewriting a snapshot does not let the writer forge digests.
- The run hash chain (`prevHash` / `recordHash`) is unkeyed SHA-256: it reveals edits only when the reader holds an anchor the writer cannot rewrite. `ArchivedRunBatch.headHash` is that anchor for the retained window, and `verifyRunChain(runs, expectedPrevHash)` checks the link.

To anchor outside the host, implement `RunArchive` and pass it as `SluiceOptions.archive`:

```ts
interface RunArchive {
  append(batch: ArchivedRunBatch): Promise<void> | void;
}

interface ArchivedRunBatch {
  readonly trimmedAt: string;
  readonly runs: readonly RunRecord[]; // oldest first, each with prevHash and recordHash
  readonly headHash: string | null;    // recordHash of the newest archived run
}
```

`append` receives each batch only after the snapshot save that trimmed it has committed. A rejected `append` keeps the batch at the head of the queue and retries it in order on the next committed write. An external sink can ship batches to append-only storage, publish `headHash` to a transparency log, or sign the batch head with a key held outside the host; the kernel treats the sink as the trusted anchor and leaves its storage format to the sink.

Verification walks the history from the anchor inward: check each archived batch with `verifyRunChain(batch.runs, previousBatch.headHash ?? null)`, then check the retained snapshot with `verifyRunChain(snapshot.runs, lastArchivedBatch.headHash ?? null)`.

## Proposal integrity digests

`computeProposalDigest` hashes the canonical JSON of all security-relevant proposal fields:

`proposalId, adapterId, actionName, manifestVersion, principalId, requesterRole, requesterScopes, scope, epoch, targetRef, expectedEntityVersion, args, reason, createdAt, expiresAt`

- Default: SHA-256 (pure TypeScript implementation in `sha256.ts`, zero runtime dependencies).
- With `integrityKey` (16+ characters): HMAC-SHA256, binding the digest to the kernel's secret.

The digest appears in `Proposal.proposalDigest`. When a human confirms, the decision event carries `expectedDigest`, which the kernel checks against three things: the digest shown to the human, the digest recomputed from stored fields, and the absence of on-disk tampering.

## Idempotency

- Idempotency records are keyed by `(principalId, idempotencyKey)` and trimmed by `policy.maxRetainedIdempotencyKeys`, independently of the run window.
- Each record stores a fingerprint of the event payload.
- Identical payload → `SILENT / DUPLICATE_IDEMPOTENCY_KEY`.
- Different payload under the same key → `BLOCKED / IDEMPOTENCY_KEY_CONFLICT`.
- Events are serialized through a per-kernel write chain, so concurrent `ingest` calls commit one after another.
