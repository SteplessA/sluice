import { open, mkdir, readFile, unlink } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { dirname } from 'node:path';
import { validateSnapshot, StorageConflictError, StorageCorruptionError, SNAPSHOT_SCHEMA_VERSION } from './snapshot.js';
import type { KernelSnapshot, SnapshotStore } from './snapshot.js';
import { cloneSnapshot } from './values.js';
import { acquireLease, fsyncDirectory, renameWithRetry } from './file-io.js';
import type { LeaseLock } from './file-io.js';

export { validateSnapshot, StorageConflictError, StorageCorruptionError, SNAPSHOT_SCHEMA_VERSION };
export type { KernelSnapshot, SnapshotStore };
export type { LedgerCounters } from './ledger.js';

function isNodeError(err: unknown): err is NodeJS.ErrnoException { return err instanceof Error && 'code' in err; }

export class MemorySnapshotStore implements SnapshotStore {
  private snapshot: KernelSnapshot | null = null;
  async load(): Promise<KernelSnapshot | null> {
    return this.snapshot ? cloneSnapshot(this.snapshot) : null;
  }
  async save(snapshot: KernelSnapshot): Promise<void> {
    this.snapshot = validateSnapshot(snapshot);
  }
}

/**
 * Crash-safe JSON file store: serializes writes in-process, coordinates writers across processes
 * through the lease lock directory (`file-io.ts`), checks a monotonic revision, and replaces the
 * target through a synced temporary file and atomic rename, fsyncing the directory when supported.
 */
export class SingleFileJsonStore implements SnapshotStore {
  private readonly filePath: string;
  private queue: Promise<void> = Promise.resolve();

  constructor(filePath: string) {
    this.filePath = filePath;
  }

  async load(): Promise<KernelSnapshot | null> {
    await this.queue.catch(() => undefined);
    return this.readSnapshot();
  }

  save(snapshot: KernelSnapshot): Promise<void> {
    const run = this.queue.then(() => this.writeSerialized(snapshot));
    this.queue = run.catch(() => undefined);
    return run;
  }

  private async readSnapshot(): Promise<KernelSnapshot | null> {
    const raw = await this.readRawSnapshot();
    if (raw === null) return null;
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch (err) {
      throw new StorageCorruptionError(`Failed to parse snapshot JSON at ${this.filePath}: ${String(err)}`);
    }
    return validateSnapshot(parsed);
  }

  private async readRawSnapshot(): Promise<string | null> {
    try {
      return await readFile(this.filePath, 'utf8');
    } catch (err) {
      if (isNodeError(err) && err.code === 'ENOENT') return null;
      throw err;
    }
  }

  private async writeSerialized(snapshot: KernelSnapshot): Promise<void> {
    const validated = validateSnapshot(snapshot);
    const validatedPlain = cloneSnapshot(validated);
    await mkdir(dirname(this.filePath), { recursive: true });
    const lock: LeaseLock = await acquireLease(this.filePath, 'Snapshot');
    let tmpPath: string | null = null;
    try {
      await this.checkRevision(validatedPlain.revision);
      tmpPath = `${this.filePath}.${process.pid}.${randomUUID()}.tmp`;
      const payload = JSON.stringify(validatedPlain, null, 2);
      const handle = await open(tmpPath, 'w', 0o600);
      try {
        await handle.writeFile(payload, 'utf8');
        await handle.sync();
      } finally {
        await handle.close().catch(() => undefined);
      }
      if (!(await lock.held())) throw new StorageConflictError(`Snapshot lock was lost before commit: ${this.filePath}`);
      await renameWithRetry(tmpPath, this.filePath);
      tmpPath = null;
      await fsyncDirectory(dirname(this.filePath));
    } catch (err) {
      if (tmpPath) await unlink(tmpPath).catch(() => undefined);
      throw err;
    } finally {
      await lock.release();
    }
  }

  private async checkRevision(nextRevision: number): Promise<void> {
    const raw = await this.readRawSnapshot();
    if (raw === null) return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch (err) {
      throw new StorageCorruptionError(`Snapshot at ${this.filePath} is not valid JSON; keeping the file as-is: ${String(err)}`);
    }
    let diskRevision: number;
    try {
      diskRevision = validateSnapshot(parsed).revision;
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      throw new StorageCorruptionError(`Snapshot at ${this.filePath} failed validation; keeping the file as-is: ${detail}`);
    }
    if (nextRevision !== diskRevision + 1) {
      throw new StorageConflictError(
        `Snapshot revision conflict: disk is at r${diskRevision}, incoming write is r${nextRevision}`,
      );
    }
  }
}

