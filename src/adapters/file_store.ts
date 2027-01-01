import { randomUUID } from 'node:crypto';
import { mkdir, open, readFile, unlink } from 'node:fs/promises';
import { dirname } from 'node:path';
import { acquireLease, fsyncDirectory, renameWithRetry } from '../file-io.js';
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
 * Serializes writes per instance, coordinates across writers with the same lease
 * lock directory as the snapshot store, re-checks ownership before the commit,
 * writes through an fsynced 0o600 temporary file, and replaces the target with
 * one atomic rename, retrying transient Windows sharing locks. When replacement
 * keeps failing, the previous official file stays intact and the save reports
 * StorageConflictError; the official file is never unlinked first.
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
    const lock = await acquireLease(this.filePath, 'Record');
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
      if (!(await lock.held())) throw new StorageConflictError(`Record file lock was lost before commit: ${this.filePath}`);
      await renameWithRetry(tmpPath, this.filePath);
      tmpPath = null;
      await fsyncDirectory(dirname(this.filePath));
      return { revision: nextRevision, records: normalized };
    } catch (err) {
      if (tmpPath) await unlink(tmpPath).catch(() => undefined);
      throw err;
    } finally {
      await lock.release();
    }
  }
}

