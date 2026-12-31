import { randomUUID } from 'node:crypto';
import { mkdir, open, readFile, rename, stat, unlink } from 'node:fs/promises';
import { dirname } from 'node:path';
import { StorageConflictError, StorageCorruptionError } from '../store.js';

export interface VersionedRecord<T> {
  readonly version: number;
  readonly record: T;
}

export interface RecordFileSnapshot<T> {
  readonly revision: number;
  readonly records: readonly VersionedRecord<T>[];
}

const RECORD_FILE_SCHEMA_VERSION = 1 as const;
const FILE_MODE = 0o600;
const LOCK_STALE_MS = 30_000;
const LOCK_WAIT_MS = 3_000;
const LOCK_POLL_MS = 25;
const RENAME_RETRY_CODES = new Set(['EPERM', 'EACCES', 'EBUSY', 'ENOTEMPTY']);

const delay = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
const isNodeError = (err: unknown): err is NodeJS.ErrnoException => err instanceof Error && 'code' in err;
const isEnoent = (err: unknown): boolean => isNodeError(err) && err.code === 'ENOENT';
const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);
const isNonNegInt = (value: unknown): value is number =>
  typeof value === 'number' && Number.isInteger(value) && value >= 0;
const isRecordEnvelope = (value: unknown): value is { version: number; record: unknown } =>
  isPlainObject(value) && isNonNegInt(value.version) && Object.hasOwn(value, 'record');

/**
 * Revision-checked JSON persistence for versioned adapter records.
 * Serializes writes per instance, coordinates across writers with a UUID-token
 * lock file, writes through an fsynced 0o600 temporary file, and replaces the
 * target with one atomic rename, retrying transient Windows sharing locks. When
 * replacement keeps failing, the previous official file stays intact and the
 * save reports StorageConflictError; the official file is never unlinked first.
 */
export class JsonRecordFile<T> {
  private readonly filePath: string;
  private readonly validateRecord: (raw: unknown) => T;
  private queue: Promise<unknown> = Promise.resolve();

  constructor(filePath: string, validateRecord: (raw: unknown) => T) {
    this.filePath = filePath;
    this.validateRecord = validateRecord;
  }

  async load(): Promise<RecordFileSnapshot<T>> {
    await this.queue.catch(() => undefined);
    return this.readSnapshot();
  }

  save(records: readonly VersionedRecord<T>[], expectedRevision: number): Promise<RecordFileSnapshot<T>> {
    const run = this.queue.then(() => this.writeSerialized(records, expectedRevision));
    this.queue = run.catch(() => undefined);
    return run;
  }

  private corrupt(detail: string): StorageCorruptionError {
    return new StorageCorruptionError(`Record file at ${this.filePath} ${detail}; keeping the file as-is`);
  }

  private async readSnapshot(): Promise<RecordFileSnapshot<T>> {
    const raw = await readFile(this.filePath, 'utf8').catch((err: unknown) => {
      if (isEnoent(err)) return null;
      throw err;
    });
    if (raw === null) return { revision: 0, records: [] };
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch (err) {
      throw this.corrupt(`is not valid JSON: ${String(err)}`);
    }
    if (!isPlainObject(parsed) || parsed.schemaVersion !== RECORD_FILE_SCHEMA_VERSION || !isNonNegInt(parsed.revision) || !Array.isArray(parsed.records)) {
      throw this.corrupt('has an invalid schemaVersion, revision, or records array');
    }
    const records = parsed.records.map((entry, i) => {
      if (!isRecordEnvelope(entry)) throw this.corrupt(`has a malformed record envelope at index ${i}`);
      try {
        return { version: entry.version, record: this.validateRecord(entry.record) };
      } catch (err) {
        throw this.corrupt(`failed validation at index ${i}: ${err instanceof Error ? err.message : String(err)}`);
      }
    });
    return { revision: parsed.revision, records };
  }

  private normalizeRecords(records: readonly VersionedRecord<T>[]): VersionedRecord<T>[] {
    if (!Array.isArray(records)) throw new RangeError('Records must be an array');
    return records.map((entry, index) => {
      if (!isRecordEnvelope(entry)) throw new RangeError(`Invalid versioned record at index ${index}`);
      return { version: entry.version, record: this.validateRecord(entry.record) };
    });
  }

  private async writeSerialized(records: readonly VersionedRecord<T>[], expectedRevision: number): Promise<RecordFileSnapshot<T>> {
    if (!isNonNegInt(expectedRevision)) throw new RangeError('expectedRevision must be a non-negative integer');
    const normalized = this.normalizeRecords(records);
    await mkdir(dirname(this.filePath), { recursive: true });
    const release = await acquireLock(`${this.filePath}.lock`);
    let tmpPath: string | null = null;
    try {
      const existing = await this.readSnapshot();
      if (existing.revision !== expectedRevision) {
        throw new StorageConflictError(
          `Record file revision conflict at ${this.filePath}: disk is at r${existing.revision}, writer expected r${expectedRevision}`,
        );
      }
      const nextRevision = expectedRevision + 1;
      const payload = JSON.stringify({ schemaVersion: RECORD_FILE_SCHEMA_VERSION, revision: nextRevision, records: normalized }, null, 2);
      tmpPath = `${this.filePath}.${randomUUID()}.tmp`;
      const handle = await open(tmpPath, 'w', FILE_MODE);
      try {
        await handle.writeFile(payload, 'utf8');
        await handle.sync();
      } finally {
        await handle.close().catch(() => undefined);
      }
      await renameWithRetry(tmpPath, this.filePath);
      tmpPath = null;
      await fsyncDirectory(dirname(this.filePath));
      return { revision: nextRevision, records: normalized };
    } catch (err) {
      if (tmpPath) await unlink(tmpPath).catch(() => undefined);
      throw err;
    } finally {
      await release();
    }
  }
}

async function probeLock(lockPath: string): Promise<'missing' | 'stale' | 'live'> {
  const now = Date.now();
  try {
    if (now - (await stat(lockPath)).mtimeMs > LOCK_STALE_MS) return 'stale';
    const parsed: unknown = JSON.parse(await readFile(lockPath, 'utf8'));
    const createdMs = isPlainObject(parsed) && typeof parsed.createdAt === 'string' ? Date.parse(parsed.createdAt) : NaN;
    return Number.isFinite(createdMs) && now - createdMs > LOCK_STALE_MS ? 'stale' : 'live';
  } catch (err) {
    return isEnoent(err) ? 'missing' : 'live';
  }
}

async function releaseLock(lockPath: string, expectedToken: string): Promise<void> {
  try {
    const parsed: unknown = JSON.parse(await readFile(lockPath, 'utf8'));
    if (isPlainObject(parsed) && parsed.token === expectedToken) await unlink(lockPath).catch(() => undefined);
  } catch { /* Leave a missing lock or another writer's lock as-is. */ }
}

async function acquireLock(lockPath: string): Promise<() => Promise<void>> {
  const token = randomUUID();
  const deadline = Date.now() + LOCK_WAIT_MS;
  for (;;) {
    try {
      const handle = await open(lockPath, 'wx', FILE_MODE);
      let wrote = false;
      try {
        await handle.writeFile(JSON.stringify({ token, createdAt: new Date().toISOString() }), 'utf8');
        wrote = true;
      } finally {
        await handle.close().catch(() => undefined);
        if (!wrote) await unlink(lockPath).catch(() => undefined);
      }
      return () => releaseLock(lockPath, token);
    } catch (err) {
      if (!isNodeError(err) || err.code !== 'EEXIST') throw err;
    }
    const status = await probeLock(lockPath);
    const removedStale = status === 'stale' && (await unlink(lockPath).then(() => true, isEnoent));
    if ((status === 'missing' || removedStale) && Date.now() <= deadline) continue;
    if (Date.now() > deadline) throw new StorageConflictError(`Record file is locked by another writer: ${lockPath}`);
    await delay(LOCK_POLL_MS);
  }
}

async function renameWithRetry(from: string, to: string): Promise<void> {
  for (let attempt = 0; attempt < 8; attempt += 1) {
    try { await rename(from, to); return; } catch (err) {
      if (!isNodeError(err) || !err.code || !RENAME_RETRY_CODES.has(err.code)) throw err;
      await delay(50 + attempt * 50);
    }
  }
  throw new StorageConflictError(`Could not replace ${to} after retrying Windows sharing locks`);
}

async function fsyncDirectory(dir: string): Promise<void> {
  let handle: Awaited<ReturnType<typeof open>> | undefined;
  try {
    handle = await open(dir, 'r');
    await handle.sync();
  } catch { /* Directory fsync is best-effort across platforms. */ }
  finally { await handle?.close().catch(() => undefined); }
}
