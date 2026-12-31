import { mkdir, open, readFile, rename, stat, unlink } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { dirname } from 'node:path';
import {
  validateSnapshot,
  type KernelSnapshot,
  type SnapshotStore,
  StorageConflictError,
  StorageCorruptionError,
  SNAPSHOT_SCHEMA_VERSION,
} from './snapshot.js';
import { cloneSnapshot } from './values.js';
import type { LedgerCounters } from './ledger.js';

export { validateSnapshot, StorageConflictError, StorageCorruptionError, SNAPSHOT_SCHEMA_VERSION };
export type { KernelSnapshot, SnapshotStore };

const LOCK_STALE_MS = 30_000;
const LOCK_WAIT_MS = 3_000;
const RENAME_RETRY_CODES = new Set(['EPERM', 'EACCES', 'EBUSY', 'ENOTEMPTY']);

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isNodeError(err: unknown): err is NodeJS.ErrnoException {
  return err instanceof Error && 'code' in err;
}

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
 * Crash-safe JSON file store:
 * - serializes writes inside this process;
 * - takes an exclusive lock file so one writer at a time commits;
 * - checks a monotonic revision so stale writers stay behind newer committed state;
 * - writes a temporary file, fsyncs it, atomically renames it over the target, and fsyncs the directory when supported.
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
    let raw: string;
    try {
      raw = await readFile(this.filePath, 'utf8');
    } catch (err) {
      if (isNodeError(err) && err.code === 'ENOENT') return null;
      throw err;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch (err) {
      throw new StorageCorruptionError(`Failed to parse snapshot JSON at ${this.filePath}: ${String(err)}`);
    }
    return validateSnapshot(parsed);
  }

  private async writeSerialized(snapshot: KernelSnapshot): Promise<void> {
    const validated = validateSnapshot(snapshot);
    const validatedPlain = cloneSnapshot(validated);
    await mkdir(dirname(this.filePath), { recursive: true });
    const release = await acquireLock(`${this.filePath}.lock`);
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
      await renameWithRetry(tmpPath, this.filePath);
      tmpPath = null;
      await fsyncDirectory(dirname(this.filePath));
    } catch (err) {
      if (tmpPath) await unlink(tmpPath).catch(() => undefined);
      throw err;
    } finally {
      await release();
    }
  }

  private async checkRevision(nextRevision: number): Promise<void> {
    let raw: string;
    try {
      raw = await readFile(this.filePath, 'utf8');
    } catch (err) {
      if (isNodeError(err) && err.code === 'ENOENT') return;
      throw err;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch (err) {
      throw new StorageCorruptionError(`Snapshot at ${this.filePath} is not valid JSON; keeping the file as-is: ${String(err)}`);
    }
    if (typeof parsed !== 'object' || parsed === null || typeof (parsed as { revision?: unknown }).revision !== 'number') {
      throw new StorageCorruptionError(`Snapshot at ${this.filePath} has no revision field; keeping the file as-is`);
    }
    const diskRevision = (parsed as { revision: number }).revision;
    if (nextRevision !== diskRevision + 1) {
      throw new StorageConflictError(
        `Snapshot revision conflict: disk is at r${diskRevision}, incoming write is r${nextRevision}`,
      );
    }
  }
}

async function acquireLock(lockPath: string): Promise<() => Promise<void>> {
  const deadline = Date.now() + LOCK_WAIT_MS;
  for (;;) {
    try {
      const handle = await open(lockPath, 'wx', 0o600);
      try {
        await handle.writeFile(`${process.pid}:${Date.now()}`, 'utf8');
      } finally {
        await handle.close().catch(() => undefined);
      }
      return async () => {
        await unlink(lockPath).catch(() => undefined);
      };
    } catch (err) {
      if (!isNodeError(err) || err.code !== 'EEXIST') throw err;
    }
    try {
      const info = await stat(lockPath);
      if (Date.now() - info.mtimeMs > LOCK_STALE_MS) {
        await unlink(lockPath).catch(() => undefined);
        continue;
      }
    } catch (err) {
      if (isNodeError(err) && err.code === 'ENOENT') continue;
    }
    if (Date.now() > deadline) {
      throw new StorageConflictError(`Snapshot file is locked by another writer: ${lockPath}`);
    }
    await delay(25);
  }
}

async function renameWithRetry(from: string, to: string): Promise<void> {
  for (let attempt = 0; attempt < 8; attempt += 1) {
    try {
      await rename(from, to);
      return;
    } catch (err) {
      if (!isNodeError(err) || !err.code || !RENAME_RETRY_CODES.has(err.code)) throw err;
      await delay(20 + attempt * 20);
    }
  }
  // Last-resort Windows fallback: replace the target file explicitly while the lock is held.
  await unlink(to).catch((err: unknown) => {
    if (!isNodeError(err) || err.code !== 'ENOENT') throw err;
  });
  await rename(from, to);
}

async function fsyncDirectory(dir: string): Promise<void> {
  let handle;
  try {
    handle = await open(dir, 'r');
    await handle.sync();
  } catch {
    // Directory fsync is best-effort across platforms; file fsync plus atomic rename already protect the data.
  } finally {
    await handle?.close().catch(() => undefined);
  }
}

export type { LedgerCounters };
