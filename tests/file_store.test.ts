import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { mkdtemp, mkdir, readFile, readdir, rm, stat, unlink, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { JsonRecordFile, type VersionedRecord } from '../src/adapters/file_store.js';
import { createEmptySnapshot } from '../src/snapshot.js';
import { SingleFileJsonStore, StorageConflictError, StorageCorruptionError } from '../src/store.js';

const busySlots = vi.hoisted(() => new Set<string>());

// Removing a slot listed in `busySlots` reports a sharing violation, as it would while another
// program holds the directory open; every other removal reaches the real filesystem.
vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  return {
    ...actual,
    rm: async (path: Parameters<typeof actual.rm>[0], options?: Parameters<typeof actual.rm>[1]) => {
      if (typeof path === 'string' && busySlots.has(resolve(path))) throw Object.assign(new Error('slot is busy'), { code: 'EBUSY' });
      return actual.rm(path, options);
    },
  };
});

interface NoteRecord {
  readonly id: string;
  readonly title: string;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function validateNote(raw: unknown): NoteRecord {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    throw new Error('Note must be an object');
  }
  const obj = raw as Record<string, unknown>;
  if (typeof obj.id !== 'string' || obj.id.trim().length === 0) {
    throw new Error('Note id must be a non-empty string');
  }
  if (typeof obj.title !== 'string' || obj.title.trim().length === 0) {
    throw new Error('Note title must be a non-empty string');
  }
  return { id: obj.id, title: obj.title };
}

async function withTempDir<T>(prefix: string, fn: (dir: string) => Promise<T>): Promise<T> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  try {
    return await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isEnoent(err: unknown): boolean {
  return err instanceof Error && 'code' in err && err.code === 'ENOENT';
}

describe('JsonRecordFile', () => {
  it('returns empty revision 0 when the file does not exist and creates missing parent directories with 0o600 mode on save', async () => {
    await withTempDir('wk-file-store-init-', async (dir) => {
      const nestedDir = join(dir, 'missing', 'nested');
      const filePath = join(nestedDir, 'notes.json');
      const store = new JsonRecordFile<NoteRecord>(filePath, validateNote);

      const initial = await store.load();
      expect(initial).toEqual({ revision: 0, records: [] });
      await expect(stat(join(dir, 'missing'))).rejects.toMatchObject({ code: 'ENOENT' });
      await expect(stat(filePath)).rejects.toMatchObject({ code: 'ENOENT' });

      const saved = await store.save([{ version: 1, record: { id: 'n1', title: 'First note' } }], 0);
      expect(saved).toEqual({
        revision: 1,
        records: [{ version: 1, record: { id: 'n1', title: 'First note' } }],
      });

      const dirStat = await stat(nestedDir);
      expect(dirStat.isDirectory()).toBe(true);
      const fileStat = await stat(filePath);
      expect(fileStat.isFile()).toBe(true);
      if (process.platform !== 'win32') {
        expect(fileStat.mode & 0o777).toBe(0o600);
      }
      await expect(stat(`${filePath}.lock`)).rejects.toMatchObject({ code: 'ENOENT' });

      const diskRaw = await readFile(filePath, 'utf8');
      expect(diskRaw).toContain('\n');
      expect(JSON.parse(diskRaw)).toEqual({
        schemaVersion: 1,
        revision: 1,
        records: [{ version: 1, record: { id: 'n1', title: 'First note' } }],
      });
    });
  });

  it('round-trips versioned records and increments revision monotonically', async () => {
    await withTempDir('wk-file-store-rt-', async (dir) => {
      const filePath = join(dir, 'notes.json');
      const writer = new JsonRecordFile<NoteRecord>(filePath, validateNote);
      const reader = new JsonRecordFile<NoteRecord>(filePath, validateNote);

      const batch1: VersionedRecord<NoteRecord>[] = [
        { version: 1, record: { id: 'n1', title: 'Alpha' } },
        { version: 3, record: { id: 'n2', title: 'Beta' } },
      ];
      const r1 = await writer.save(batch1, 0);
      expect(r1).toEqual({ revision: 1, records: batch1 });
      expect(await reader.load()).toEqual({ revision: 1, records: batch1 });

      const batch2: VersionedRecord<NoteRecord>[] = [
        { version: 2, record: { id: 'n1', title: 'Alpha v2' } },
        { version: 4, record: { id: 'n2', title: 'Beta v4' } },
        { version: 1, record: { id: 'n3', title: 'Gamma' } },
      ];
      const r2 = await writer.save(batch2, 1);
      expect(r2).toEqual({ revision: 2, records: batch2 });
      expect(await reader.load()).toEqual({ revision: 2, records: batch2 });

      const r3 = await writer.save([], 2);
      expect(r3).toEqual({ revision: 3, records: [] });
      expect(await reader.load()).toEqual({ revision: 3, records: [] });
    });
  });

  it('rejects a stale writer with StorageConflictError when disk revision exceeds expectedRevision', async () => {
    await withTempDir('wk-file-store-cas-', async (dir) => {
      const filePath = join(dir, 'notes.json');
      const storeA = new JsonRecordFile<NoteRecord>(filePath, validateNote);
      const storeB = new JsonRecordFile<NoteRecord>(filePath, validateNote);

      expect(await storeA.load()).toEqual({ revision: 0, records: [] });
      expect(await storeB.load()).toEqual({ revision: 0, records: [] });

      await storeA.save([{ version: 1, record: { id: 'n1', title: 'From A' } }], 0);
      await expect(storeB.save([{ version: 1, record: { id: 'n2', title: 'From B' } }], 0)).rejects.toBeInstanceOf(
        StorageConflictError,
      );
      expect(await storeA.load()).toEqual({
        revision: 1,
        records: [{ version: 1, record: { id: 'n1', title: 'From A' } }],
      });

      // Concurrent race between two independent instances targeting revision 1.
      const [resA, resB] = await Promise.allSettled([
        storeA.save([{ version: 2, record: { id: 'n1', title: 'A wins race' } }], 1),
        storeB.save([{ version: 2, record: { id: 'n1', title: 'B wins race' } }], 1),
      ]);
      const fulfilled = [resA, resB].filter((r) => r.status === 'fulfilled');
      const rejected = [resA, resB].filter((r) => r.status === 'rejected');
      expect(fulfilled).toHaveLength(1);
      expect(rejected).toHaveLength(1);
      expect((rejected[0] as PromiseRejectedResult).reason).toBeInstanceOf(StorageConflictError);
      expect((fulfilled[0] as PromiseFulfilledResult<{ revision: number }>).value.revision).toBe(2);

      const latest = await storeA.load();
      expect(latest.revision).toBe(2);
      await expect(stat(`${filePath}.lock`)).rejects.toMatchObject({ code: 'ENOENT' });
    });
  });

  it('rejects a writer whose expectedRevision is ahead of the file on disk without changing it', async () => {
    await withTempDir('wk-file-store-cas-ahead-', async (dir) => {
      const filePath = join(dir, 'notes.json');
      const store = new JsonRecordFile<NoteRecord>(filePath, validateNote);

      await store.save([{ version: 1, record: { id: 'n1', title: 'Original' } }], 0);
      const before = await readFile(filePath, 'utf8');

      await expect(store.save([{ version: 2, record: { id: 'n1', title: 'Ahead' } }], 5)).rejects.toBeInstanceOf(
        StorageConflictError,
      );
      expect(await readFile(filePath, 'utf8')).toBe(before);
      expect(await store.load()).toEqual({
        revision: 1,
        records: [{ version: 1, record: { id: 'n1', title: 'Original' } }],
      });
    });
  });

  it('keeps the official file untouched and cleans its temp file when the final replace fails', async () => {
    await withTempDir('wk-file-store-replace-failed-', async (dir) => {
      const filePath = join(dir, 'notes.json');
      const store = new JsonRecordFile<NoteRecord>(filePath, validateNote);
      await store.save([{ version: 1, record: { id: 'n1', title: 'Original' } }], 0);
      const before = await readFile(filePath, 'utf8');

      // Occupy the official path with a non-empty directory so no rename can
      // land there. The save must fail, the directory and marker must remain
      // intact, and no temporary file may be left behind.
      const occupiedPath = join(dir, 'occupied');
      const markerPath = join(occupiedPath, 'keep', 'marker.txt');
      await mkdir(join(occupiedPath, 'keep'), { recursive: true });
      await writeFile(markerPath, 'x', 'utf8');
      const occupiedStore = new JsonRecordFile<NoteRecord>(occupiedPath, validateNote);

      await expect(occupiedStore.save([{ version: 1, record: { id: 'n1', title: 'Blocked' } }], 0)).rejects.toThrow(
        /EISDIR|EPERM|EACCES|ENOTEMPTY|Could not replace/,
      );
      expect((await stat(occupiedPath)).isDirectory()).toBe(true);
      expect(await readFile(markerPath, 'utf8')).toBe('x');
      await expect(stat(`${occupiedPath}.lock`)).rejects.toMatchObject({ code: 'ENOENT' });
      expect((await readdir(dir)).filter((name) => name.endsWith('.tmp') || name.endsWith('.bak'))).toEqual([]);
      expect(await readFile(filePath, 'utf8')).toBe(before);

      // The regular file path still replaces atomically and reads back cleanly.
      await expect(store.save([{ version: 2, record: { id: 'n1', title: 'Second' } }], 1)).resolves.toEqual({
        revision: 2,
        records: [{ version: 2, record: { id: 'n1', title: 'Second' } }],
      });
      expect(await store.load()).toEqual({
        revision: 2,
        records: [{ version: 2, record: { id: 'n1', title: 'Second' } }],
      });
      expect(await readFile(filePath, 'utf8')).not.toBe(before);
    });
  });

  it('replaces through a single atomic rename and never unlinks the official file first', () => {
    const source = readFileSync(new URL('../src/adapters/file_store.ts', import.meta.url), 'utf8');
    expect(source).not.toMatch(/unlink\([^)]*filePath[^)]*\)/);
    expect(source).not.toMatch(/unlink\(\s*to\s*\)/);
    expect(source).toContain('await renameWithRetry(tmpPath, this.filePath)');
  });

  it('SingleFileJsonStore replaces the snapshot file via a single atomic rename and releases through its own token slot', async () => {
    const source = readFileSync(new URL('../src/store.ts', import.meta.url), 'utf8');
    expect(source).not.toMatch(/unlink\(\s*to\s*\)/);
    expect(source).toContain('await renameWithRetry(tmpPath, this.filePath)');
    expect(source).toContain('if (!(await lock.held())) throw new StorageConflictError');

    await withTempDir('sluice-snapshot-lock-', async (dir) => {
      const filePath = join(dir, 'snapshot.json');
      const lockDir = `${filePath}.lock.d`;
      const staleSlot = join(lockDir, '1.foreign-token');
      await mkdir(staleSlot, { recursive: true });
      const stale = new Date(Date.now() - 60_000);
      await utimes(staleSlot, stale, stale);
      const store = new SingleFileJsonStore(filePath);
      const snap = createEmptySnapshot('2026-01-10T09:00:00.000Z');
      await store.save({ ...snap, revision: 1 });
      await expect(stat(lockDir)).rejects.toMatchObject({ code: 'ENOENT' });
      expect((await store.load())?.revision).toBe(1);
    });
  });

  it('SingleFileJsonStore lets only one of two concurrent writers take over stale lease slots', async () => {
    await withTempDir('sluice-snapshot-takeover-', async (dir) => {
      const filePath = join(dir, 'snapshot.json');
      const lockDir = `${filePath}.lock.d`;
      const staleSlot = join(lockDir, '1.foreign-token');
      await mkdir(staleSlot, { recursive: true });
      const stale = new Date(Date.now() - 60_000);
      await utimes(staleSlot, stale, stale);
      const snap = createEmptySnapshot('2026-01-10T09:00:00.000Z');
      const storeA = new SingleFileJsonStore(filePath);
      const storeB = new SingleFileJsonStore(filePath);

      const outcomes = await Promise.allSettled([
        storeA.save({ ...snap, revision: 1 }),
        storeB.save({ ...snap, revision: 1 }),
      ]);

      expect(outcomes.filter((outcome) => outcome.status === 'fulfilled')).toHaveLength(1);
      const rejected = outcomes.find((outcome): outcome is PromiseRejectedResult => outcome.status === 'rejected');
      expect(rejected?.reason).toBeInstanceOf(StorageConflictError);
      await expect(stat(lockDir)).rejects.toMatchObject({ code: 'ENOENT' });
      expect((await storeA.load())?.revision).toBe(1);
    });
  });

  it('SingleFileJsonStore waits while a fresh lease slot exists and commits after it clears', async () => {
    await withTempDir('sluice-snapshot-wait-', async (dir) => {
      const filePath = join(dir, 'snapshot.json');
      const lockDir = `${filePath}.lock.d`;
      const staleSlot = join(lockDir, '1.foreign-token');
      const liveSlot = join(lockDir, '2.live-token');
      await mkdir(staleSlot, { recursive: true });
      await mkdir(liveSlot, { recursive: true });
      const stale = new Date(Date.now() - 60_000);
      await utimes(staleSlot, stale, stale);
      const store = new SingleFileJsonStore(filePath);
      const snap = createEmptySnapshot('2026-01-10T09:00:00.000Z');

      const releaser = setTimeout(() => {
        void rm(liveSlot, { recursive: true, force: true }).catch(() => undefined);
      }, 80);
      try {
        await store.save({ ...snap, revision: 1 });
        await expect(stat(lockDir)).rejects.toMatchObject({ code: 'ENOENT' });
        await expect(stat(staleSlot)).rejects.toMatchObject({ code: 'ENOENT' });
      } finally {
        clearTimeout(releaser);
      }
      expect((await store.load())?.revision).toBe(1);
    });
  });

  it('SingleFileJsonStore respects a fresh legacy lock file, clears a stale one, and leaves foreign entries alone', async () => {
    await withTempDir('sluice-snapshot-legacy-', async (dir) => {
      const filePath = join(dir, 'snapshot.json');
      const legacyPath = `${filePath}.lock`;
      await writeFile(legacyPath, '12345:0:old-holder', 'utf8');
      const store = new SingleFileJsonStore(filePath);
      const snap = createEmptySnapshot('2026-01-10T09:00:00.000Z');

      const releaser = setTimeout(() => {
        void unlink(legacyPath).catch(() => undefined);
      }, 80);
      try {
        await store.save({ ...snap, revision: 1 });
      } finally {
        clearTimeout(releaser);
      }
      expect((await store.load())?.revision).toBe(1);

      await writeFile(legacyPath, '12345:0:old-holder', 'utf8');
      const stale = new Date(Date.now() - 60_000);
      await utimes(legacyPath, stale, stale);
      const lockDir = `${filePath}.lock.d`;
      await mkdir(lockDir, { recursive: true });
      await writeFile(join(lockDir, 'notes.txt'), 'keep', 'utf8');
      await mkdir(join(lockDir, '0.zero-gen'));
      await store.save({ ...snap, revision: 2 });
      expect((await readdir(lockDir)).sort()).toEqual(['0.zero-gen', 'notes.txt']);
      expect(existsSync(legacyPath)).toBe(false);
    });
  });

  it('SingleFileJsonStore reports a conflict when a fresh lease slot stays held past the wait window', async () => {
    await withTempDir('sluice-snapshot-timeout-', async (dir) => {
      const filePath = join(dir, 'snapshot.json');
      const liveSlot = join(`${filePath}.lock.d`, '1.live-token');
      await mkdir(liveSlot, { recursive: true });
      const store = new SingleFileJsonStore(filePath);
      const snap = createEmptySnapshot('2026-01-10T09:00:00.000Z');
      await expect(store.save({ ...snap, revision: 1 })).rejects.toBeInstanceOf(StorageConflictError);
      expect((await stat(liveSlot)).isDirectory()).toBe(true);
    });
  });

  it('SingleFileJsonStore refuses to take over once the slot generation is exhausted', async () => {
    await withTempDir('sluice-snapshot-gen-', async (dir) => {
      const filePath = join(dir, 'snapshot.json');
      const lockDir = `${filePath}.lock.d`;
      const maxSlot = join(lockDir, '999999999999999.foreign-token');
      await mkdir(maxSlot, { recursive: true });
      const stale = new Date(Date.now() - 60_000);
      await utimes(maxSlot, stale, stale);
      const store = new SingleFileJsonStore(filePath);
      const snap = createEmptySnapshot('2026-01-10T09:00:00.000Z');

      await expect(store.save({ ...snap, revision: 1 })).rejects.toThrow(/generation exhausted/);
      expect((await readdir(lockDir)).sort()).toEqual(['999999999999999.foreign-token']);
      expect(existsSync(filePath)).toBe(false);
    });
  });

  it('SingleFileJsonStore still honours a legacy lock file created during an active lease', async () => {
    await withTempDir('sluice-snapshot-legacy-mid-', async (dir) => {
      const filePath = join(dir, 'snapshot.json');
      const legacyPath = `${filePath}.lock`;
      const lockDir = `${filePath}.lock.d`;
      const store = new SingleFileJsonStore(filePath);
      const snap = createEmptySnapshot('2026-01-10T09:00:00.000Z');

      const save = store.save({ ...snap, revision: 1 });
      const start = Date.now();
      while (Date.now() - start < 500) {
        try {
          if ((await readdir(lockDir)).length > 0) break;
        } catch (err) {
          if (!isEnoent(err)) throw err;
        }
        await delay(5);
      }
      await writeFile(legacyPath, '12345:0:late-legacy-holder', 'utf8');
      await delay(150);
      expect(existsSync(filePath)).toBe(false);

      await unlink(legacyPath);
      await expect(save).rejects.toBeInstanceOf(StorageConflictError);
      expect(existsSync(filePath)).toBe(false);
      await expect(store.save({ ...snap, revision: 1 })).resolves.toBeUndefined();
      expect((await store.load())?.revision).toBe(1);
      await expect(stat(lockDir)).rejects.toMatchObject({ code: 'ENOENT' });
    });
  });

  it('SingleFileJsonStore stops a takeover with a conflict while a stale lease slot cannot be removed', async () => {
    await withTempDir('sluice-snapshot-stuck-', async (dir) => {
      const filePath = join(dir, 'snapshot.json');
      const lockDir = `${filePath}.lock.d`;
      const stuckSlot = join(lockDir, '1.foreign-token');
      await mkdir(stuckSlot, { recursive: true });
      const stale = new Date(Date.now() - 60_000);
      await utimes(stuckSlot, stale, stale);
      busySlots.add(resolve(stuckSlot));
      try {
        const store = new SingleFileJsonStore(filePath);
        const snap = createEmptySnapshot('2026-01-10T09:00:00.000Z');

        await expect(store.save({ ...snap, revision: 1 })).rejects.toThrow(/could not be cleared/);
        expect(existsSync(filePath)).toBe(false);
        expect(await readdir(lockDir)).toEqual(['1.foreign-token']);

        busySlots.clear();
        await expect(store.save({ ...snap, revision: 1 })).resolves.toBeUndefined();
        expect((await store.load())?.revision).toBe(1);
        await expect(stat(lockDir)).rejects.toMatchObject({ code: 'ENOENT' });
      } finally {
        busySlots.clear();
      }
    });
  });

  it('throws StorageCorruptionError naming the file path and preserves malformed bytes untouched', async () => {
    await withTempDir('wk-file-store-corrupt-', async (dir) => {
      const filePath = join(dir, 'notes.json');
      const store = new JsonRecordFile<NoteRecord>(filePath, validateNote);

      const malformedPayloads = [
        '{ "schemaVersion": 1, "revision": ',
        JSON.stringify([]),
        JSON.stringify({ schemaVersion: 2, revision: 0, records: [] }),
        JSON.stringify({ schemaVersion: 1, revision: -1, records: [] }),
        JSON.stringify({ schemaVersion: 1, revision: 1.5, records: [] }),
        JSON.stringify({ schemaVersion: 1, revision: 1, records: 'not-an-array' }),
        JSON.stringify({ schemaVersion: 1, revision: 1, records: [{ version: 1 }] }),
        JSON.stringify({ schemaVersion: 1, revision: 1, records: [{ version: -1, record: { id: 'n1', title: 'Ok' } }] }),
        JSON.stringify({ schemaVersion: 1, revision: 1, records: [{ version: 1, record: { id: '', title: 'Bad' } }] }),
      ];

      for (const raw of malformedPayloads) {
        await writeFile(filePath, raw, 'utf8');

        let caught: unknown;
        try {
          await store.load();
        } catch (err) {
          caught = err;
        }
        expect(caught).toBeInstanceOf(StorageCorruptionError);
        expect((caught as Error).message).toContain(filePath);
        expect(await readFile(filePath, 'utf8')).toBe(raw);

        let saveCaught: unknown;
        try {
          await store.save([{ version: 1, record: { id: 'n1', title: 'Fresh' } }], 0);
        } catch (err) {
          saveCaught = err;
        }
        expect(saveCaught).toBeInstanceOf(StorageCorruptionError);
        expect((saveCaught as Error).message).toContain(filePath);
        expect(await readFile(filePath, 'utf8')).toBe(raw);
      }
    });
  });

  it('waits for a live lock holder to release and commits cleanly', async () => {
    await withTempDir('wk-file-store-wait-', async (dir) => {
      const filePath = join(dir, 'notes.json');
      const lockPath = `${filePath}.lock`;
      const store = new JsonRecordFile<NoteRecord>(filePath, validateNote);

      await writeFile(lockPath, JSON.stringify({ token: randomUUID(), createdAt: new Date().toISOString() }), 'utf8');
      const releaser = setTimeout(() => {
        void unlink(lockPath).catch(() => undefined);
      }, 120);

      try {
        const saved = await store.save([{ version: 1, record: { id: 'n1', title: 'Committed after wait' } }], 0);
        expect(saved).toEqual({
          revision: 1,
          records: [{ version: 1, record: { id: 'n1', title: 'Committed after wait' } }],
        });
        expect(await store.load()).toEqual(saved);
        await expect(stat(lockPath)).rejects.toMatchObject({ code: 'ENOENT' });
      } finally {
        clearTimeout(releaser);
      }
    });
  });

  it('recovers a stale lock older than 30 seconds and commits', async () => {
    await withTempDir('wk-file-store-stale-', async (dir) => {
      const filePath = join(dir, 'notes.json');
      const lockPath = `${filePath}.lock`;
      const store = new JsonRecordFile<NoteRecord>(filePath, validateNote);

      // Case 1: stale by file mtime older than 30 seconds.
      const staleDate = new Date(Date.now() - 45_000);
      await writeFile(lockPath, JSON.stringify({ token: randomUUID(), createdAt: new Date().toISOString() }), 'utf8');
      await utimes(lockPath, staleDate, staleDate);

      const r1 = await store.save([{ version: 1, record: { id: 'n1', title: 'Recovered via mtime' } }], 0);
      expect(r1.revision).toBe(1);
      await expect(stat(lockPath)).rejects.toMatchObject({ code: 'ENOENT' });

      // Case 2: stale by backdated createdAt older than 30 seconds even with fresh mtime.
      const staleIso = new Date(Date.now() - 45_000).toISOString();
      await writeFile(lockPath, JSON.stringify({ token: randomUUID(), createdAt: staleIso }), 'utf8');

      const r2 = await store.save([{ version: 2, record: { id: 'n1', title: 'Recovered via createdAt' } }], 1);
      expect(r2.revision).toBe(2);
      await expect(stat(lockPath)).rejects.toMatchObject({ code: 'ENOENT' });
    });
  });

  it('writes lock metadata using a UUID token without touching process globals and removes only its own lock on release', async () => {
    await withTempDir('wk-file-store-lock-meta-', async (dir) => {
      const filePath = join(dir, 'notes.json');
      const lockPath = `${filePath}.lock`;
      const seeder = new JsonRecordFile<NoteRecord>(filePath, validateNote);
      await seeder.save([{ version: 1, record: { id: 'seed-1', title: 'Initial' } }], 0);

      // During the second save, normalizeRecords runs before acquireLock (lockPath absent)
      // and readSnapshot runs while the lock is actively held, letting us inspect lockPath
      // and swap in a foreign token deterministically before releaseLock runs.
      let observedMeta: Record<string, unknown> | null = null;
      let swappedForeign = false;
      const store = new JsonRecordFile<NoteRecord>(filePath, (raw) => {
        const validated = validateNote(raw);
        if (!swappedForeign && existsSync(lockPath)) {
          observedMeta = JSON.parse(readFileSync(lockPath, 'utf8')) as Record<string, unknown>;
          writeFileSync(
            lockPath,
            JSON.stringify({ token: 'foreign-holder-token', createdAt: new Date().toISOString() }),
            'utf8',
          );
          swappedForeign = true;
        }
        return validated;
      });

      const saved = await store.save([{ version: 2, record: { id: 'seed-1', title: 'Updated' } }], 1);
      expect(saved.revision).toBe(2);

      expect(swappedForeign).toBe(true);
      expect(observedMeta).not.toBeNull();
      const meta = observedMeta as unknown as Record<string, unknown>;
      expect(Object.keys(meta).sort()).toEqual(['createdAt', 'token']);
      expect(typeof meta.token).toBe('string');
      expect(meta.token as string).toMatch(UUID_RE);
      expect(typeof meta.createdAt).toBe('string');
      expect(Number.isFinite(Date.parse(meta.createdAt as string))).toBe(true);

      // Release must leave the foreign holder's lock as-is.
      const remaining = JSON.parse(await readFile(lockPath, 'utf8')) as { token: string };
      expect(remaining.token).toBe('foreign-holder-token');

      // Once the foreign lock is cleared, a normal save removes its own lock on release.
      await unlink(lockPath);
      const beforeNormal = await store.load();
      await store.save([{ version: 3, record: { id: 'seed-1', title: 'Own lock cleanup' } }], beforeNormal.revision);
      await expect(stat(lockPath)).rejects.toMatchObject({ code: 'ENOENT' });
    });
  });

  it('rejects with StorageConflictError when a lock remains held past the wait window', async () => {
    await withTempDir('wk-file-store-timeout-', async (dir) => {
      const filePath = join(dir, 'notes.json');
      const lockPath = `${filePath}.lock`;
      const store = new JsonRecordFile<NoteRecord>(filePath, validateNote);

      const foreignPayload = JSON.stringify({ token: randomUUID(), createdAt: new Date().toISOString() });
      await writeFile(lockPath, foreignPayload, 'utf8');

      const startedAt = Date.now();
      let caught: unknown;
      try {
        await store.save([{ version: 1, record: { id: 'n1', title: 'Blocked by lock' } }], 0);
      } catch (err) {
        caught = err;
      }
      const elapsedMs = Date.now() - startedAt;

      expect(caught).toBeInstanceOf(StorageConflictError);
      expect((caught as Error).message).toContain(lockPath);
      expect(elapsedMs).toBeGreaterThanOrEqual(2_900);
      expect(elapsedMs).toBeLessThan(5_000);
      expect(await readFile(lockPath, 'utf8')).toBe(foreignPayload);
    });
  });
});
