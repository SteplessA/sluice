import {
  assertIsoTimestamp,
  cloneFrozen,
  cloneSnapshot,
  entityMapKey,
  isPlainObject,
  type ActionPermit,
  type Delegation,
  type EntitySnapshot,
  type IdempotencyRecord,
  type Proposal,
  type RunRecord,
} from './ir.js';
import { type LedgerCounters } from './ledger.js';
import { checkDelegationRow } from './delegation.js';
import {
  checkLedger,
  checkPermit,
  checkProposal,
  checkRun,
  checkSafeId,
  checkScope,
  checkSnapshot,
  fail,
  isNonNegInt,
  HEX64,
} from './snapshot-checks.js';

export const SNAPSHOT_SCHEMA_VERSION = 3 as const;
export const MAX_SNAPSHOT_RUNS = 100_000;

export interface SnapshotStore {
  load(): Promise<KernelSnapshot | null>;
  save(snapshot: KernelSnapshot): Promise<void>;
}

export interface KernelSnapshot {
  readonly schemaVersion: typeof SNAPSHOT_SCHEMA_VERSION;
  revision: number;
  seq: number;
  epochs: Record<string, number>;
  entities: Record<string, EntitySnapshot>;
  proposals: Proposal[];
  permits: ActionPermit[];
  /** Owner-granted expiring delegations for sensors and agents. */
  delegations: Delegation[];
  runs: RunRecord[];
  idempotencyRecords: IdempotencyRecord[];
  ledger: LedgerCounters;
}

export class StorageCorruptionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'StorageCorruptionError';
  }
}

export class StorageConflictError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'StorageConflictError';
  }
}

export function createEmptySnapshot(nowIso: string): KernelSnapshot {
  assertIsoTimestamp(nowIso, 'now');
  return {
    schemaVersion: SNAPSHOT_SCHEMA_VERSION,
    revision: 0,
    seq: 0,
    epochs: {},
    entities: {},
    proposals: [],
    permits: [],
    delegations: [],
    runs: [],
    idempotencyRecords: [],
    ledger: { dayKey: nowIso.slice(0, 10), byPrincipal: {} },
  };
}

export function freezeReadView<T>(value: T): Readonly<T> {
  return cloneFrozen(value);
}

function checkDelegations(raw: unknown): void {
  if (!Array.isArray(raw)) fail('Snapshot delegations must be an array');
  const seen = new Set<string>();
  raw.forEach((row, i) => {
    const label = `delegation[${i}]`;
    try {
      checkDelegationRow(row, label);
    } catch (err) {
      fail(`${label}: ${err instanceof Error ? err.message : String(err)}`);
    }
    const id = (row as { delegationId: string }).delegationId;
    if (seen.has(id)) fail(`Duplicate delegation id: ${id}`);
    seen.add(id);
  });
}

/**
 * Surfaces proposals left in `executing` by an interrupted process as redacted `uncertain`
 * records on load. Their payload leaves the snapshot; the consumed permit and the
 * handover record keep the interrupted effect visible.
 */
export function recoverExecutingProposals(snapshot: KernelSnapshot): KernelSnapshot {
  if (!snapshot.proposals.some((p) => p.status === 'executing')) return snapshot;
  const proposals = snapshot.proposals.map((p) =>
    p.status === 'executing'
      ? {
          ...p,
          status: 'uncertain' as const,
          redacted: true,
          args: {},
          beforeSnapshot: null,
          resolutionNote: 'Execution interrupted before its outcome was recorded',
        }
      : p,
  );
  return { ...snapshot, proposals };
}

/** Deeply validates a persisted snapshot and returns a detached mutable copy. Every failure is a StorageCorruptionError. */
export function validateSnapshot(raw: unknown): KernelSnapshot {
  try {
    if (!isPlainObject(raw)) fail('Snapshot root must be a plain object');
    if (raw.schemaVersion !== SNAPSHOT_SCHEMA_VERSION) fail(`Unsupported snapshot schemaVersion: ${String(raw.schemaVersion)}`);
    if (!isNonNegInt(raw.revision)) fail('Snapshot revision must be a non-negative integer');
    if (!isNonNegInt(raw.seq)) fail('Snapshot seq must be a non-negative integer');
    if (!isPlainObject(raw.epochs)) fail('Snapshot epochs must be an object');
    for (const [key, value] of Object.entries(raw.epochs)) {
      const parts = key.split('::');
      if (parts.length !== 2) fail(`Invalid epoch key: ${key}`);
      checkSafeId(parts[0], 'epoch principal');
      checkScope(parts[1], 'epoch scope');
      if (!isNonNegInt(value)) fail(`Invalid epoch value for ${key}`);
    }
    if (!isPlainObject(raw.entities)) fail('Snapshot entities must be an object');
    for (const [key, value] of Object.entries(raw.entities)) {
      checkSnapshot(value, `entity ${key}`);
      if (entityMapKey((value as EntitySnapshot).ref) !== key) fail(`Entity key mismatch: ${key}`);
    }
    if (!Array.isArray(raw.proposals)) fail('Snapshot proposals must be an array');
    raw.proposals.forEach((p, i) => checkProposal(p, i));
    if (!Array.isArray(raw.permits)) fail('Snapshot permits must be an array');
    raw.permits.forEach((p, i) => checkPermit(p, i));
    checkDelegations(raw.delegations);
    if (!Array.isArray(raw.runs)) fail('Snapshot runs must be an array');
    if (raw.runs.length > MAX_SNAPSHOT_RUNS) fail('Snapshot runs exceed the supported size');
    raw.runs.forEach((r, i) => checkRun(r, i));
    if (!Array.isArray(raw.idempotencyRecords)) fail('Snapshot idempotencyRecords must be an array');
    const seenKeys = new Set<string>();
    raw.idempotencyRecords.forEach((rec, i) => {
      if (!isPlainObject(rec)) fail(`idempotencyRecord[${i}] must be an object`);
      checkSafeId(rec.principalId, `idempotencyRecord[${i}].principalId`);
      checkSafeId(rec.key, `idempotencyRecord[${i}].key`);
      if (typeof rec.fingerprint !== 'string' || !HEX64.test(rec.fingerprint)) fail(`idempotencyRecord[${i}].fingerprint is malformed`);
      const composite = `${rec.principalId}::${rec.key}`;
      if (seenKeys.has(composite)) fail(`Duplicate idempotency record: ${composite}`);
      seenKeys.add(composite);
    });
    checkLedger(raw.ledger);
    const cloned = cloneSnapshot(raw);
    // Normalize entity references once more on the detached copy so all nested values are fresh plain JSON.
    return cloned as unknown as KernelSnapshot;
  } catch (err) {
    if (err instanceof StorageCorruptionError) throw err;
    throw new StorageCorruptionError(`Snapshot failed validation: ${err instanceof Error ? err.message : String(err)}`);
  }
}
