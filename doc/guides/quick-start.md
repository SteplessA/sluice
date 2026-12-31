# Quick start

## Requirements

- Node.js 22 or newer
- pnpm (the repository pins `pnpm@11.21.0` through `packageManager`)

## Commands

```bash
pnpm install
pnpm verify   # typecheck -> test typecheck -> build -> full test suite
```

Individual scripts:

| Script | Purpose |
|---|---|
| `pnpm typecheck` | TypeScript check for `src/` |
| `pnpm typecheck:tests` | TypeScript check for `tests/` and `vitest.config.ts` |
| `pnpm build` | Emit `dist/` with declarations and source maps |
| `pnpm test` | Vitest run: architecture invariants plus the kernel and sample adapter suites |

Demos and host entry points — the CLI, the loopback Web console, timers, the adapter bridge and the bridged reference adapters — live in [`sluice-examples`](https://github.com/SteplessA/sluice-examples), which depends on this package.

## Embedding the kernel

```ts
import {
  MemoryRunArchive,
  SingleFileJsonStore,
  Sluice,
  type Principal,
} from '@steplessa/sluice';
import { LocalTodoAdapter } from '@steplessa/sluice/adapters/todo_adapter';

const alice: Principal = { id: 'alice', role: 'owner', scopes: ['local:todo'] };
const todo = new LocalTodoAdapter([
  { id: 'todo-1', ownerId: 'alice', title: 'Write plan', done: false, locked: false, completedAt: null },
]);

const kernel = await Sluice.create({
  store: new SingleFileJsonStore('./data/kernel.snapshot.json'), // optional; defaults to in-memory
  archive: new MemoryRunArchive(),                               // optional RunArchive sink for aged-out runs
  providers: [todo],
  // clock: () => new Date().toISOString(),                       // optional; defaults to system clock
  // policy: { maxActionsPerDay: 200, maxRetainedRuns: 10_000, maxRetainedIdempotencyKeys: 10_000, quietHours: { startHour: 22, endHour: 8 } },
  // integrityKey: process.env.KERNEL_INTEGRITY_KEY,              // optional HMAC key (16+ chars)
});

// 1. Read-only queries return frozen output via ingestWithOutput without storing query output in RunRecord.
const listed = await kernel.ingestWithOutput({
  kind: 'action.request',
  eventId: 'evt-0',
  idempotencyKey: 'idem-0',
  occurredAt: '2026-01-10T08:59:00.000Z',
  source: 'cli',
  principal: alice,
  adapterId: 'local-todo',
  actionName: 'todo.list',
  args: {},
});
// listed.output?.items holds the frozen query result

// 2. A request that needs confirmation returns DEFERRED with a proposalId.
const deferred = await kernel.ingest({
  kind: 'action.request',
  eventId: 'evt-1',
  idempotencyKey: 'idem-1',
  occurredAt: '2026-01-10T09:00:00.000Z',
  source: 'cli',
  principal: alice,
  adapterId: 'local-todo',
  actionName: 'todo.delete',
  args: { id: 'todo-1' },
  reason: 'User asked to remove the item',
});

// 3. The owner sees the pending proposal and its digest.
const pending = kernel.getPendingProposals(alice);
const digest = pending[0]!.proposalDigest;

// 4. Confirmation names that digest.
const committed = await kernel.ingest({
  kind: 'proposal.decision',
  eventId: 'evt-2',
  idempotencyKey: 'idem-2',
  occurredAt: '2026-01-10T09:05:00.000Z',
  source: 'cli',
  principal: alice,
  proposalId: deferred.proposalId!,
  decision: 'approve',
  expectedDigest: digest,
});
// committed.terminal === 'COMMIT' and committed.code === 'PROPOSAL_EXECUTED'
```

The example timestamps lie in the past. The kernel rejects an `occurredAt` only when it is later than kernel time plus 5 minutes (`INVALID_EVENT_TIME`), and proposal expiry is measured against kernel time when the decision arrives. See [`../reference/events.md`](../reference/events.md).

## Configuration options

`Sluice.create(options)` accepts:

| Option | Default | Notes |
|---|---|---|
| `store` | `new MemorySnapshotStore()` | Any `{ load(), save(snapshot) }` implementation |
| `archive` | none | Optional `RunArchive` (`{ append(batch) }`) receiving hash-linked batches as runs age out |
| `providers` | `[]` | Capability adapters registered at creation |
| `clock` | `() => new Date().toISOString()` | Returns canonical UTC timestamps; read once per event |
| `policy` | `DEFAULT_LEDGER_POLICY` | Partial overrides merged with defaults and validated (including `maxRetainedRuns` and `maxRetainedIdempotencyKeys` in `1..100_000`) |
| `policyEvaluator` | `defaultPolicyEvaluator` | Synchronous `(ctx) => PolicyDecision` |
| `integrityKey` | none | 16+ character secret enabling HMAC proposal digests |

## Read views

| Method | Returns |
|---|---|
| `listManifests()` | Frozen list of registered action manifests |
| `getSnapshot(principal)` | Frozen entity projections visible to that principal |
| `getPendingProposals(principal)` | Frozen pending proposals the principal requested or is authorized to confirm as an owner. A proposal past its `expiresAt` stays listed until a decision resolves it as `expired`. |
| `getRunRecords(principal)` | Frozen run records executed by the principal or on their behalf under an active delegation |
| `getPermits(principal)` | Frozen permits for the principal and delegated runs within its scopes |

All views are deep-frozen copies; mutating them leaves kernel state untouched and throws in strict mode.
