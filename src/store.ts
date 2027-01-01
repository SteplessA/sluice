import { lstat, mkdir, open, readdir, readFile, rename, rm, rmdir, unlink, utimes } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { basename, dirname, join } from 'node:path';
import { validateSnapshot, StorageConflictError, StorageCorruptionError, SNAPSHOT_SCHEMA_VERSION } from './snapshot.js';
import type { KernelSnapshot, SnapshotStore } from './snapshot.js';
import { cloneSnapshot } from './values.js';

export { validateSnapshot, StorageConflictError, StorageCorruptionError, SNAPSHOT_SCHEMA_VERSION };
export type { KernelSnapshot, SnapshotStore };
export type { LedgerCounters } from './ledger.js';

const LOCK_STALE_MS = 30_000;
const LOCK_WAIT_MS = 3_000;
const LOCK_POLL_MS = 25;
const LOCK_RENEW_MS = 10_000;
const LOCK_DIR_SUFFIX = '.lock.d';
/** Slot name `<gen>.<token>`; a canonical 15-digit generation keeps generation arithmetic exact. */
const LOCK_ENTRY = /^([1-9]\d{0,14})\.([0-9a-z-]+)$/;
const MAX_LOCK_GEN = 999_999_999_999_999;
const RENAME_RETRY_CODES = new Set(['EPERM', 'EACCES', 'EBUSY', 'ENOTEMPTY']);

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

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
 * through a token-named lease lock directory, checks a monotonic revision, and replaces the target
 * through a synced temporary file and atomic rename, fsyncing the directory when supported.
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
    const lock = await acquireLock(this.filePath);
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

interface LockEntry {
  readonly gen: number;
  readonly name: string;
  readonly path: string;
}

interface LockHandle {
  held(): Promise<boolean>;
  release(): Promise<void>;
}

async function readEntries(lockDir: string): Promise<LockEntry[]> {
  let names: string[];
  try {
    names = await readdir(lockDir);
  } catch (err) {
    if (isNodeError(err) && err.code === 'ENOENT') return [];
    throw err;
  }
  const entries: LockEntry[] = [];
  for (const name of names) {
    const match = LOCK_ENTRY.exec(name);
    if (match) entries.push({ gen: Number(match[1]), name, path: join(lockDir, name) });
  }
  return entries;
}

/** Age of a lock path in milliseconds, or null when the path does not exist. */
async function entryAge(path: string): Promise<number | null> {
  try {
    return Date.now() - (await lstat(path)).mtimeMs;
  } catch (err) {
    if (isNodeError(err) && err.code === 'ENOENT') return null;
    throw err;
  }
}

/** Fresh entries among `entries`, or null when an entry vanished mid-scan. */
async function freshEntries(entries: readonly LockEntry[]): Promise<LockEntry[] | null> {
  const fresh: LockEntry[] = [];
  for (const entry of entries) {
    const age = await entryAge(entry.path);
    if (age === null) return null;
    if (age <= LOCK_STALE_MS) fresh.push(entry);
  }
  return fresh;
}

/**
 * A claim on `name` holds while its slot is fresh and no other slot is fresh; returns the stale
 * entries, or null once superseded. Listing gaps are retried, and a verifying holder (`patient`)
 * also waits out a contender's transient slot, but gives up once its own slot expires or the
 * other slot stays fresh.
 */
async function claimOthers(lockDir: string, name: string, patient: boolean): Promise<LockEntry[] | null> {
  for (let attempt = 0; attempt < 4; attempt += 1) {
    if (attempt > 0) await delay(LOCK_POLL_MS);
    const entries = await readEntries(lockDir);
    const own = entries.find((entry) => entry.name === name);
    if (!own) { if (patient) continue; else return null; }
    const fresh = await freshEntries(entries);
    if (fresh === null) continue;
    if (fresh.length === 1 && fresh[0] === own) return entries.filter((entry) => entry !== own);
    if (!patient || fresh.length === 0) return null;
  }
  return null;
}

/** A fresh `<file>.lock` from the earlier protocol still holds the lock; a stale one is removed. */
async function legacyLockBlocks(filePath: string): Promise<boolean> {
  const legacyPath = `${filePath}.lock`;
  const age = await entryAge(legacyPath);
  if (age === null) return false;
  if (age <= LOCK_STALE_MS) return true;
  await unlink(legacyPath).catch(() => undefined);
  return false;
}

/** Retries removal of a stale slot; true once the path no longer exists. */
async function clearStale(path: string): Promise<boolean> {
  for (let attempt = 0; attempt < 5; attempt += 1) {
    if (await entryAge(path) === null) return true;
    await rm(path, { recursive: true, force: true }).catch(() => undefined);
    if (await entryAge(path) === null) return true;
    await delay(LOCK_POLL_MS);
  }
  return false;
}

/**
 * Cross-process lease lock: each writer owns a `<gen>.<token>` slot in `<file>.lock.d/` (exclusive
 * `mkdir`, generation after any stale slots), renews it while writing, and release removes only its
 * own slot; a stale slot is removed only by a verified holder. Leases expire after 30 s, the wait
 * budget is 3 s, and a fresh pre-lease `<file>.lock` is honoured. Bounded scheduling remains
 * necessary: a pause longer than the stale window after the ownership check can still be superseded.
 */
async function acquireLock(filePath: string): Promise<LockHandle> {
  const lockDir = join(dirname(filePath), `${basename(filePath)}${LOCK_DIR_SUFFIX}`);
  const deadline = Date.now() + LOCK_WAIT_MS;
  for (;;) {
    if (Date.now() > deadline) {
      throw new StorageConflictError(`Snapshot file is locked by another writer: ${filePath}`);
    }
    try {
      await mkdir(lockDir, { recursive: true, mode: 0o700 });
    } catch (err) {
      if (!(isNodeError(err) && err.code === 'ENOENT')) throw err;
      await delay(LOCK_POLL_MS);
      continue;
    }
    if (await legacyLockBlocks(filePath)) {
      await delay(LOCK_POLL_MS);
      continue;
    }
    const entries = await readEntries(lockDir);
    const fresh = await freshEntries(entries);
    if (fresh === null || fresh.length > 0) {
      await delay(LOCK_POLL_MS);
      continue;
    }
    const top = entries.reduce((max, entry) => Math.max(max, entry.gen), 0);
    if (top >= MAX_LOCK_GEN) {
      throw new StorageConflictError(`Snapshot lock generation exhausted at ${filePath}`);
    }
    const gen = top + 1;
    const token = randomUUID();
    const name = `${gen}.${token}`;
    const slotPath = join(lockDir, name);
    try {
      await mkdir(slotPath, { mode: 0o700 });
    } catch (err) {
      if (!(isNodeError(err) && (err.code === 'EEXIST' || err.code === 'ENOENT'))) throw err;
      await delay(LOCK_POLL_MS);
      continue;
    }
    let owned = false;
    let timer: ReturnType<typeof setInterval> | undefined;
    const lose = (): false => {
      owned = false;
      clearInterval(timer);
      return false;
    };
    let queue: Promise<boolean> = Promise.resolve(true);
    /** Refreshes the slot only while the claim holds; the timestamp is taken before the check. */
    const renew = (): Promise<boolean> => {
      const run = queue.then(async () => {
        const now = new Date();
        if (!owned) return false;
        if (!(await claimOthers(lockDir, name, true))) return lose();
        await utimes(slotPath, now, now).catch(() => undefined);
        return (await claimOthers(lockDir, name, true)) !== null ? true : lose();
      });
      queue = run.catch(() => false);
      return run;
    };
    const dropSlot = async (): Promise<void> => {
      lose();
      await rm(slotPath, { recursive: true, force: true }).catch(() => undefined);
    };
    try {
      const stale = await claimOthers(lockDir, name, false);
      if (stale === null) {
        await dropSlot();
        // A jittered pause keeps two simultaneous claimants from retrying in lockstep.
        await delay(LOCK_POLL_MS * (1 + (Number.parseInt(token.slice(0, 2), 16) % 4)));
        continue;
      }
      for (const entry of stale) {
        if (!(await clearStale(entry.path))) {
          throw new StorageConflictError(`Snapshot lock slot could not be cleared: ${entry.path}`);
        }
      }
      owned = true;
      timer = setInterval(() => void renew().catch(lose), LOCK_RENEW_MS);
      timer.unref();
      if (!(await renew())) { await dropSlot(); await delay(LOCK_POLL_MS); continue; }
      return {
        held: async () => {
          if (await legacyLockBlocks(filePath)) return lose();
          return (await renew()) && !(await legacyLockBlocks(filePath)) ? true : lose();
        },
        release: async () => {
          await dropSlot();
          await rmdir(lockDir).catch(() => undefined);
        },
      };
    } catch (err) {
      await dropSlot();
      throw err;
    }
  }
}

async function renameWithRetry(from: string, to: string): Promise<void> {
  for (let attempt = 0; attempt < 8; attempt += 1) {
    try {
      await rename(from, to);
      return;
    } catch (err) {
      if (!isNodeError(err) || !err.code || !RENAME_RETRY_CODES.has(err.code)) throw err;
      await delay(50 + attempt * 50);
    }
  }
  throw new StorageConflictError(`Could not replace ${to} after retrying Windows sharing locks`);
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
