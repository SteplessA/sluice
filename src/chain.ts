import { cloneFrozen, type RunRecord } from './ir.js';
import { sha256Canonical } from './values.js';

/** Run body fields covered by the audit hash chain (everything except the hash itself). */
export type RunChainBody = Omit<RunRecord, 'recordHash'>;

/** SHA-256 over the previous run hash and this run's body, linking the run log end to end. */
export function hashRunChain(body: RunChainBody): string {
  return sha256Canonical(body);
}

/** Last hash in the retained run window, or null when the window is empty. */
export function lastRunHash(runs: readonly RunRecord[]): string | null {
  return runs.length === 0 ? null : runs[runs.length - 1]!.recordHash;
}

/**
 * Recomputes every link of the hash chain and reports whether the persisted run log is intact.
 * When `expectedPrevHash` is given, the first record must link to that anchor: `null` for a
 * complete log, or the archived head hash for a window that follows archived batches.
 */
export function verifyRunChain(runs: readonly RunRecord[], expectedPrevHash?: string | null): boolean {
  let prevHash: string | null = runs.length === 0 ? null : runs[0]!.prevHash;
  if (expectedPrevHash !== undefined && prevHash !== expectedPrevHash) return false;
  for (const run of runs) {
    if (run.prevHash !== prevHash) return false;
    const { recordHash, ...rest } = run;
    if (hashRunChain({ ...rest, prevHash }) !== recordHash) return false;
    prevHash = recordHash;
  }
  return true;
}

/** A batch of run records that aged out of the active retention window. */
export interface ArchivedRunBatch {
  readonly trimmedAt: string;
  readonly runs: readonly RunRecord[];
  /** recordHash of the newest archived run, linking the batch to the retained window. */
  readonly headHash: string | null;
}

/** Pluggable sink that receives run records leaving the active retention window. */
export interface RunArchive {
  append(batch: ArchivedRunBatch): Promise<void> | void;
}

/** In-memory archive useful for tests, demos and embedding into larger pipelines. */
export class MemoryRunArchive implements RunArchive {
  private readonly batches: ArchivedRunBatch[] = [];

  append(batch: ArchivedRunBatch): void {
    this.batches.push(cloneFrozen(batch));
  }

  listBatches(): readonly ArchivedRunBatch[] {
    return cloneFrozen(this.batches);
  }

  listRuns(): readonly RunRecord[] {
    return cloneFrozen(this.batches.flatMap((batch) => batch.runs));
  }
}
