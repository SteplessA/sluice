import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { mkdtemp, mkdir, readFile, readdir, rm, stat, unlink, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { JsonRecordFile, type VersionedRecord } from '../src/adapters/file_store.js';
import { createEmptySnapshot } from '../src/snapshot.js';
import { SingleFileJsonStore, StorageConflictError, StorageCorruptionError } from '../src/store.js';

const busySlots = vi.hoisted(() => new Set<string>());
const fsProbes = vi.hoisted<{ current: FsProbes | null }>(() => ({ current: null }));

/** Observers that run before the real call, letting a test act at an exact point of a writer's flow. */
interface FsProbes {
  readFile?: (path: string) => Promise<void> | void;
  readdir?: (path: string) => Promise<void> | void;
  lstat?: (path: string) => Promise<void> | void;
  utimes?: (path: string) => Promise<void> | void;
}

// Removing a slot listed in `busySlots` reports a sharing violation, as it would while another
// program holds the directory open; every other removal reaches the real filesystem. The probed
// calls notify `fsProbes` first and then reach the real filesystem unchanged.
vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  type FsCall = (...args: any[]) => Promise<unknown>;
  const probed = (name: keyof FsProbes, call: FsCall): FsCall => async (path: any, ...rest: any[]) => {
    if (typeof path === 'string') await fsProbes.current?.[name]?.(path);
    return call(path, ...rest);
  };
  return {
    ...actual,
    rm: async (path: Parameters<typeof actual.rm>[0], options?: Parameters<typeof actual.rm>[1]) => {
      if (typeof path === 'string' && busySlots.has(resolve(path))) throw Object.assign(new Error('slot is busy'), { code: 'EBUSY' });
      return actual.rm(path, options);
    },
    readFile: probed('readFile', actual.readFile as unknown as FsCall),
    readdir: probed('readdir', actual.readdir as unknown as FsCall),
    lstat: probed('lstat', actual.lstat as unknown as FsCall),
    utimes: probed('utimes', actual.utimes as unknown as FsCall),
  };
});

afterEach(() => {
  fsProbes.current = null;
  busySlots.clear();
  vi.useRealTimers();
});

interface NoteRecord {
  readonly id: string;
  readonly title: string;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** Canonical lease slot name `<gen>.<token>`, the same shape the persistence layer accepts. */
const SLOT_NAME_RE = /^[1-9]\d{0,14}\.[0-9a-z-]+$/;
const MAX_SLOT_GEN = 999_999_999_999_999;
const SNAPSHOT_TIME = '2026-01-10T09:00:00.000Z';

/** Value captured inside a test probe; fails loudly when the probe never ran. */
function observed(value: string | null, what: string): string {
  if (value === null) throw new Error(`${what} was never observed`);
  return value;
}

/** Slot directories currently listed in `lockDir`. */
async function slotsIn(lockDir: string): Promise<string[]> {
  try {
    return (await readdir(lockDir)).filter((name) => SLOT_NAME_RE.test(name));
  } catch (err) {
    if (isEnoent(err)) return [];
    throw err;
  }
}

/** Real-time age of a lock path, bypassing any test probes: the filesystem time is the authority. */
async function realAge(path: string): Promise<number | null> {
  const actual = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises');
  try {
    return Date.now() - (await actual.lstat(path)).mtimeMs;
  } catch (err) {
    if (isEnoent(err)) return null;
    throw err;
  }
}

/**
 * Moves a lock path into the past until its age is measured in real time, retrying while the clock
 * resolution lags the requested offset. A contention file appears with its mtime already at `now`,
 * so its age and the process clock could otherwise be captured in either order.
 */
async function untilStale(path: string): Promise<void> {
  for (let attempt = 0; attempt < 50; attempt += 1) {
    const past = new Date(Date.now() - 40_000);
    await utimes(path, past, past);
    if (((await realAge(path)) ?? Number.POSITIVE_INFINITY) > 31_000) return;
    await delay(10);
  }
  throw new Error(`Could not age ${path} past the lease window`);
}

/** Temporary files left next to the data file by a write in progress or a failed replace. */
async function tempFilesIn(dir: string): Promise<string[]> {
  return (await readdir(dir)).filter((name) => name.endsWith('.tmp'));
}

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
      expect(existsSync(`${filePath}.lock`)).toBe(false);
      await expect(stat(`${filePath}.lock.d`)).rejects.toMatchObject({ code: 'ENOENT' });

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
      await expect(stat(`${filePath}.lock.d`)).rejects.toMatchObject({ code: 'ENOENT' });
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
      expect(existsSync(`${occupiedPath}.lock`)).toBe(false);
      await expect(stat(`${occupiedPath}.lock.d`)).rejects.toMatchObject({ code: 'ENOENT' });
      expect(await tempFilesIn(dir)).toEqual([]);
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
      await expect(stat(`${filePath}.lock.d`)).rejects.toMatchObject({ code: 'ENOENT' });
    });
  });

  it('replaces through a single atomic rename and never unlinks the official file first', () => {
    const source = readFileSync(new URL('../src/adapters/file_store.ts', import.meta.url), 'utf8');
    expect(source).not.toMatch(/unlink\([^)]*filePath[^)]*\)/);
    expect(source).not.toMatch(/unlink\(\s*to\s*\)/);
    expect(source).toContain('await renameWithRetry(tmpPath, this.filePath)');
    expect(source).toContain('if (!(await lock.held())) throw new StorageConflictError');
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
        await expect(stat(`${filePath}.lock.d`)).rejects.toMatchObject({ code: 'ENOENT' });
      }
    });
  });

  it('waits out a fresh lease slot held by another writer and commits after it clears', async () => {
    await withTempDir('wk-file-store-wait-', async (dir) => {
      const filePath = join(dir, 'notes.json');
      const lockDir = `${filePath}.lock.d`;
      const liveSlot = join(lockDir, '1.live-token');
      await mkdir(liveSlot, { recursive: true });
      const store = new JsonRecordFile<NoteRecord>(filePath, validateNote);

      // The first directory scan observes the fresh slot; the second happens after the foreign
      // holder has cleared it, so the writer must wait for that release rather than take it over.
      let scans = 0;
      let waitedMs = 0;
      fsProbes.current = {
        readdir: async (path) => {
          if (path !== lockDir) return;
          scans += 1;
          if (scans === 2) {
            const startedAt = Date.now();
            await delay(60);
            await rm(liveSlot, { recursive: true, force: true });
            waitedMs = Date.now() - startedAt;
          }
        },
      };
      try {
        const saved = await store.save([{ version: 1, record: { id: 'n1', title: 'Committed after wait' } }], 0);
        expect(saved).toEqual({
          revision: 1,
          records: [{ version: 1, record: { id: 'n1', title: 'Committed after wait' } }],
        });
      } finally {
        fsProbes.current = null;
      }
      expect(scans).toBeGreaterThanOrEqual(2);
      expect(waitedMs).toBeGreaterThanOrEqual(50);
      expect(await store.load()).toEqual({
        revision: 1,
        records: [{ version: 1, record: { id: 'n1', title: 'Committed after wait' } }],
      });
      await expect(stat(lockDir)).rejects.toMatchObject({ code: 'ENOENT' });
    });
  });

  it('respects a fresh legacy lock file and replaces a stale one', async () => {
    await withTempDir('wk-file-store-legacy-', async (dir) => {
      const filePath = join(dir, 'notes.json');
      const legacyPath = `${filePath}.lock`;
      const lockDir = `${filePath}.lock.d`;
      const store = new JsonRecordFile<NoteRecord>(filePath, validateNote);

      // A fresh `<file>.lock` from the earlier lock-file protocol blocks the writer: it is read
      // before any lease is claimed, and the foreign holder itself clears it here.
      await writeFile(legacyPath, JSON.stringify({ token: randomUUID(), createdAt: new Date().toISOString() }), 'utf8');
      let observedWhileLegacyHeld: { slots: string[]; committed: boolean } | null = null;
      fsProbes.current = {
        lstat: async (path) => {
          if (path !== legacyPath || observedWhileLegacyHeld !== null) return;
          observedWhileLegacyHeld = { slots: await slotsIn(lockDir), committed: existsSync(filePath) };
          await delay(60);
          await unlink(legacyPath);
        },
      };
      try {
        const r1 = await store.save([{ version: 1, record: { id: 'n1', title: 'Committed after legacy release' } }], 0);
        expect(r1.revision).toBe(1);
      } finally {
        fsProbes.current = null;
      }
      expect(observedWhileLegacyHeld).toEqual({ slots: [], committed: false });
      await expect(stat(legacyPath)).rejects.toMatchObject({ code: 'ENOENT' });
      await expect(stat(lockDir)).rejects.toMatchObject({ code: 'ENOENT' });

      // A legacy lock older than the 30 s window is stale and is removed by the writer itself.
      await writeFile(legacyPath, JSON.stringify({ token: randomUUID(), createdAt: new Date().toISOString() }), 'utf8');
      await untilStale(legacyPath);
      const r2 = await store.save([{ version: 2, record: { id: 'n1', title: 'Recovered via stale legacy' } }], 1);
      expect(r2.revision).toBe(2);
      expect(existsSync(legacyPath)).toBe(false);
      await expect(stat(lockDir)).rejects.toMatchObject({ code: 'ENOENT' });
    });
  });

  it('rejects with StorageConflictError when a fresh lease slot stays held past the wait window', async () => {
    await withTempDir('wk-file-store-timeout-', async (dir) => {
      const filePath = join(dir, 'notes.json');
      const lockDir = `${filePath}.lock.d`;
      const liveSlot = join(lockDir, '1.live-token');
      await mkdir(liveSlot, { recursive: true });
      const store = new JsonRecordFile<NoteRecord>(filePath, validateNote);

      const startedAt = Date.now();
      let caught: unknown;
      try {
        await store.save([{ version: 1, record: { id: 'n1', title: 'Blocked by lock' } }], 0);
      } catch (err) {
        caught = err;
      }
      const elapsedMs = Date.now() - startedAt;

      expect(caught).toBeInstanceOf(StorageConflictError);
      expect((caught as Error).message).toContain('Record file is locked by another writer');
      expect((caught as Error).message).toContain(filePath);
      expect(elapsedMs).toBeGreaterThanOrEqual(2_900);
      expect((await stat(liveSlot)).isDirectory()).toBe(true);
      expect(existsSync(filePath)).toBe(false);
      expect(await tempFilesIn(dir)).toEqual([]);
    });
  });

  it('holds a private UUID-token lease slot during the write and removes it on release', async () => {
    await withTempDir('wk-file-store-slot-', async (dir) => {
      const filePath = join(dir, 'notes.json');
      const lockDir = `${filePath}.lock.d`;
      const store = new JsonRecordFile<NoteRecord>(filePath, validateNote);

      let seenSlots: string[] | null = null;
      let seenMode = 0;
      fsProbes.current = {
        readFile: async (path) => {
          if (path !== filePath || seenSlots !== null) return;
          seenSlots = await slotsIn(lockDir);
          const [first] = seenSlots;
          if (first) seenMode = (await stat(join(lockDir, first))).mode & 0o777;
        },
      };
      try {
        await store.save([{ version: 1, record: { id: 'n1', title: 'Held while writing' } }], 0);
      } finally {
        fsProbes.current = null;
      }

      expect(seenSlots).not.toBeNull();
      const slots = seenSlots ?? [];
      expect(slots).toHaveLength(1);
      const [gen, token] = observed(slots[0] ?? null, 'lease slot').split('.');
      expect(gen).toBe('1');
      expect(token).toMatch(UUID_RE);
      if (process.platform !== 'win32') expect(seenMode).toBe(0o700);
      await expect(stat(lockDir)).rejects.toMatchObject({ code: 'ENOENT' });
      await expect(stat(`${filePath}.lock`)).rejects.toMatchObject({ code: 'ENOENT' });
    });
  });

  it('keeps the previous file and leaves the foreign slot when its lease is lost before commit', async () => {
    await withTempDir('wk-file-store-lost-', async (dir) => {
      const filePath = join(dir, 'notes.json');
      const lockDir = `${filePath}.lock.d`;
      const contenderSlot = join(lockDir, '2.contender-token');
      const store = new JsonRecordFile<NoteRecord>(filePath, validateNote);
      await store.save([{ version: 1, record: { id: 'n1', title: 'Original' } }], 0);
      const before = await readFile(filePath, 'utf8');

      // The renewal that runs just before the commit touches the writer's slot a second time
      // (the first touch verifies the fresh claim). At that exact moment another writer takes
      // over: the writer's slot is gone and a fresh contender slot claims the lock.
      let ownSlotPath: string | null = null;
      let touches = 0;
      fsProbes.current = {
        utimes: async (path) => {
          if (!path.startsWith(lockDir)) return;
          ownSlotPath ??= path;
          if (path !== ownSlotPath) return;
          touches += 1;
          if (touches !== 2) return;
          await rm(path, { recursive: true, force: true });
          await mkdir(contenderSlot);
        },
      };
      try {
        await expect(store.save([{ version: 2, record: { id: 'n1', title: 'Too late' } }], 1)).rejects.toThrow(
          /Record file lock was lost before commit/,
        );
      } finally {
        fsProbes.current = null;
      }

      expect(ownSlotPath).not.toBeNull();
      expect(touches).toBe(2);
      expect(existsSync(observed(ownSlotPath, 'own lease slot'))).toBe(false);
      expect((await stat(contenderSlot)).isDirectory()).toBe(true);
      expect(await readFile(filePath, 'utf8')).toBe(before);
      expect(await tempFilesIn(dir)).toEqual([]);

      await rm(contenderSlot, { recursive: true, force: true });
      const saved = await store.save([{ version: 2, record: { id: 'n1', title: 'Retried after takeover' } }], 1);
      expect(saved).toEqual({ revision: 2, records: [{ version: 2, record: { id: 'n1', title: 'Retried after takeover' } }] });
      await expect(stat(lockDir)).rejects.toMatchObject({ code: 'ENOENT' });
    });
  });
});

describe('SingleFileJsonStore', () => {
  it('replaces the snapshot file via a single atomic rename and releases through its own lease slot', async () => {
    const source = readFileSync(new URL('../src/store.ts', import.meta.url), 'utf8');
    expect(source).not.toMatch(/unlink\(\s*to\s*\)/);
    expect(source).toContain('await renameWithRetry(tmpPath, this.filePath)');
    expect(source).toContain('if (!(await lock.held())) throw new StorageConflictError');

    await withTempDir('sluice-snapshot-lock-', async (dir) => {
      const filePath = join(dir, 'snapshot.json');
      const lockDir = `${filePath}.lock.d`;
      const staleSlot = join(lockDir, '1.foreign-token');
      await mkdir(staleSlot, { recursive: true });
      await untilStale(staleSlot);
      const store = new SingleFileJsonStore(filePath);
      const snap = createEmptySnapshot(SNAPSHOT_TIME);
      await store.save({ ...snap, revision: 1 });
      await expect(stat(lockDir)).rejects.toMatchObject({ code: 'ENOENT' });
      expect((await store.load())?.revision).toBe(1);
    });
  });

  it('rejects saving over a parseable corrupt snapshot and keeps its bytes untouched', async () => {
    await withTempDir('sluice-snapshot-corrupt-save-', async (dir) => {
      const filePath = join(dir, 'snapshot.json');
      const corrupt = JSON.stringify({
        ...createEmptySnapshot(SNAPSHOT_TIME),
        revision: 1,
        entities: { 'bad::key': 'not-an-entity' },
      });
      await writeFile(filePath, corrupt, 'utf8');
      const store = new SingleFileJsonStore(filePath);

      let caught: unknown;
      try {
        await store.save({ ...createEmptySnapshot(SNAPSHOT_TIME), revision: 2 });
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(StorageCorruptionError);
      expect((caught as Error).message).toContain(filePath);
      expect(await readFile(filePath, 'utf8')).toBe(corrupt);
      expect(await tempFilesIn(dir)).toEqual([]);
      await expect(stat(`${filePath}.lock.d`)).rejects.toMatchObject({ code: 'ENOENT' });
    });
  });

  it('lets only one of two concurrent writers take over stale lease slots', async () => {
    await withTempDir('sluice-snapshot-takeover-', async (dir) => {
      const filePath = join(dir, 'snapshot.json');
      const lockDir = `${filePath}.lock.d`;
      const staleSlot = join(lockDir, '1.foreign-token');
      await mkdir(staleSlot, { recursive: true });
      await untilStale(staleSlot);
      const snap = createEmptySnapshot(SNAPSHOT_TIME);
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
      const liveSlot = join(lockDir, '1.live-token');
      await mkdir(liveSlot, { recursive: true });
      const store = new SingleFileJsonStore(filePath);
      const snap = createEmptySnapshot(SNAPSHOT_TIME);

      // The first scan sees the fresh foreign slot, so the writer must wait. The second scan runs
      // only after a poll delay; the foreign holder clears its slot during that scan.
      let scans = 0;
      let clearedOnLaterPoll = false;
      fsProbes.current = {
        readdir: async (path) => {
          if (path !== lockDir) return;
          scans += 1;
          if (scans === 2) {
            clearedOnLaterPoll = true;
            await rm(liveSlot, { recursive: true, force: true });
          }
        },
      };
      try {
        await store.save({ ...snap, revision: 1 });
      } finally {
        fsProbes.current = null;
      }
      expect(scans).toBeGreaterThanOrEqual(2);
      expect(clearedOnLaterPoll).toBe(true);
      await expect(stat(lockDir)).rejects.toMatchObject({ code: 'ENOENT' });
      expect((await store.load())?.revision).toBe(1);
    });
  });

  it('SingleFileJsonStore respects a fresh legacy lock file, clears a stale one, and leaves foreign entries alone', async () => {
    await withTempDir('sluice-snapshot-legacy-', async (dir) => {
      const filePath = join(dir, 'snapshot.json');
      const legacyPath = `${filePath}.lock`;
      const lockDir = `${filePath}.lock.d`;
      await writeFile(legacyPath, '12345:0:old-holder', 'utf8');
      const store = new SingleFileJsonStore(filePath);
      const snap = createEmptySnapshot(SNAPSHOT_TIME);

      // A fresh legacy lock blocks the writer: it is read before any slot is claimed, and the
      // foreign holder clears it after a while.
      let observedWhileLegacyHeld: { slots: string[]; committed: boolean } | null = null;
      fsProbes.current = {
        lstat: async (path) => {
          if (path !== legacyPath || observedWhileLegacyHeld !== null) return;
          observedWhileLegacyHeld = { slots: await slotsIn(lockDir), committed: existsSync(filePath) };
          await delay(60);
          await unlink(legacyPath);
        },
      };
      try {
        await store.save({ ...snap, revision: 1 });
      } finally {
        fsProbes.current = null;
      }
      expect(observedWhileLegacyHeld).toEqual({ slots: [], committed: false });
      expect((await store.load())?.revision).toBe(1);

      // A stale legacy lock is cleared by the writer; ordinary entries in the lock directory stay.
      await writeFile(legacyPath, '12345:0:old-holder', 'utf8');
      await untilStale(legacyPath);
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
      const snap = createEmptySnapshot(SNAPSHOT_TIME);
      const startedAt = Date.now();
      await expect(store.save({ ...snap, revision: 1 })).rejects.toThrow(/Snapshot file is locked by another writer/);
      expect(Date.now() - startedAt).toBeGreaterThanOrEqual(2_900);
      expect((await stat(liveSlot)).isDirectory()).toBe(true);
      expect(existsSync(filePath)).toBe(false);
      expect(await tempFilesIn(dir)).toEqual([]);
    });
  });

  it('SingleFileJsonStore refuses to take over once the slot generation is exhausted', async () => {
    await withTempDir('sluice-snapshot-gen-', async (dir) => {
      const filePath = join(dir, 'snapshot.json');
      const lockDir = `${filePath}.lock.d`;
      const maxSlot = join(lockDir, `${MAX_SLOT_GEN}.foreign-token`);
      await mkdir(maxSlot, { recursive: true });
      await untilStale(maxSlot);
      const store = new SingleFileJsonStore(filePath);
      const snap = createEmptySnapshot(SNAPSHOT_TIME);

      await expect(store.save({ ...snap, revision: 1 })).rejects.toThrow(/generation exhausted/);
      expect(await slotsIn(lockDir)).toEqual([`${MAX_SLOT_GEN}.foreign-token`]);
      expect(existsSync(filePath)).toBe(false);
    });
  });

  it('SingleFileJsonStore still honours a legacy lock file created during an active lease', async () => {
    await withTempDir('sluice-snapshot-legacy-mid-', async (dir) => {
      const filePath = join(dir, 'snapshot.json');
      const legacyPath = `${filePath}.lock`;
      const lockDir = `${filePath}.lock.d`;
      const store = new SingleFileJsonStore(filePath);
      const snap = createEmptySnapshot(SNAPSHOT_TIME);

      // The writer reads the snapshot for the revision check while it already holds its lease.
      // A legacy holder appears at that point, so the commit-time legacy check must see it and
      // stop the commit; the lease slot is released and no snapshot file is written.
      let legacyCreatedDuringLease = false;
      fsProbes.current = {
        readFile: async (path) => {
          if (path !== filePath || legacyCreatedDuringLease) return;
          legacyCreatedDuringLease = true;
          expect(await slotsIn(lockDir)).toHaveLength(1);
          writeFileSync(legacyPath, '12345:0:late-legacy-holder', 'utf8');
        },
      };
      try {
        await expect(store.save({ ...snap, revision: 1 })).rejects.toThrow(/Snapshot lock was lost before commit/);
      } finally {
        fsProbes.current = null;
      }
      expect(legacyCreatedDuringLease).toBe(true);
      expect(existsSync(filePath)).toBe(false);
      expect(existsSync(legacyPath)).toBe(true);
      expect(await slotsIn(lockDir)).toEqual([]);
      expect(await tempFilesIn(dir)).toEqual([]);

      await unlink(legacyPath);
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
      await untilStale(stuckSlot);
      busySlots.add(resolve(stuckSlot));
      try {
        const store = new SingleFileJsonStore(filePath);
        const snap = createEmptySnapshot(SNAPSHOT_TIME);

        await expect(store.save({ ...snap, revision: 1 })).rejects.toThrow(/could not be cleared/);
        expect(existsSync(filePath)).toBe(false);
        expect(await slotsIn(lockDir)).toEqual(['1.foreign-token']);

        busySlots.clear();
        await expect(store.save({ ...snap, revision: 1 })).resolves.toBeUndefined();
        expect((await store.load())?.revision).toBe(1);
        await expect(stat(lockDir)).rejects.toMatchObject({ code: 'ENOENT' });
      } finally {
        busySlots.clear();
      }
    });
  });

  it('SingleFileJsonStore refuses to commit once another writer takes over before the commit check', async () => {
    await withTempDir('sluice-snapshot-lost-', async (dir) => {
      const filePath = join(dir, 'snapshot.json');
      const lockDir = `${filePath}.lock.d`;
      const contenderSlot = join(lockDir, '2.contender-token');
      const store = new SingleFileJsonStore(filePath);
      const snap = createEmptySnapshot(SNAPSHOT_TIME);

      // The first touch verifies the fresh claim while acquiring; the second touch belongs to the
      // renewal inside the commit-time ownership check. At that moment another writer removes the
      // writer's slot and claims the lock itself.
      let ownSlotPath: string | null = null;
      let touches = 0;
      fsProbes.current = {
        utimes: async (path) => {
          if (!path.startsWith(lockDir)) return;
          ownSlotPath ??= path;
          if (path !== ownSlotPath) return;
          touches += 1;
          if (touches !== 2) return;
          await rm(path, { recursive: true, force: true });
          await mkdir(contenderSlot);
        },
      };
      try {
        await expect(store.save({ ...snap, revision: 1 })).rejects.toThrow(/Snapshot lock was lost before commit/);
      } finally {
        fsProbes.current = null;
      }

      expect(ownSlotPath).not.toBeNull();
      expect(touches).toBe(2);
      expect(existsSync(observed(ownSlotPath, 'own lease slot'))).toBe(false);
      expect((await stat(contenderSlot)).isDirectory()).toBe(true);
      expect(existsSync(filePath)).toBe(false);
      expect(await tempFilesIn(dir)).toEqual([]);

      await rm(contenderSlot, { recursive: true, force: true });
      await expect(store.save({ ...snap, revision: 1 })).resolves.toBeUndefined();
      expect((await store.load())?.revision).toBe(1);
      await expect(stat(lockDir)).rejects.toMatchObject({ code: 'ENOENT' });
    });
  });

  it('SingleFileJsonStore waits out a contender slot that clears during the renewal check', async () => {
    await withTempDir('sluice-snapshot-patient-', async (dir) => {
      const filePath = join(dir, 'snapshot.json');
      const lockDir = `${filePath}.lock.d`;
      const store = new SingleFileJsonStore(filePath);
      const snap = createEmptySnapshot(SNAPSHOT_TIME);
      let contender: string | null = null;

      // During the renewal before commit, a contender briefly creates its own fresh slot. A
      // verifying holder must wait for that transient slot to clear instead of giving up its
      // claim: the contender appears while the holder touches its slot, is seen by the first
      // scan after the touch, and is gone by the retry.
      let scansAfterContender = 0;
      let touches = 0;
      fsProbes.current = {
        utimes: async (path) => {
          if (!path.startsWith(lockDir)) return;
          touches += 1;
          if (touches !== 2 || contender !== null) return;
          const gen = Number(basename(path).split('.')[0]);
          contender = join(lockDir, `${gen + 1}.contender-token`);
          await mkdir(contender);
        },
        readdir: async (path) => {
          if (path !== lockDir || contender === null) return;
          scansAfterContender += 1;
          if (scansAfterContender === 2) await rm(contender, { recursive: true, force: true });
        },
      };
      try {
        await store.save({ ...snap, revision: 1 });
      } finally {
        fsProbes.current = null;
      }

      expect(contender).not.toBeNull();
      expect(scansAfterContender).toBeGreaterThanOrEqual(2);
      expect(existsSync(observed(contender, 'contender slot'))).toBe(false);
      expect((await store.load())?.revision).toBe(1);
      await expect(stat(lockDir)).rejects.toMatchObject({ code: 'ENOENT' });
    });
  });

  it('SingleFileJsonStore runs a periodic renewal only after the in-flight renewal finishes', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    await withTempDir('sluice-snapshot-renew-', async (dir) => {
      const filePath = join(dir, 'snapshot.json');
      const lockDir = `${filePath}.lock.d`;
      const store = new SingleFileJsonStore(filePath);
      const snap = createEmptySnapshot(SNAPSHOT_TIME);
      const events: string[] = [];
      let touches = 0;
      let timerFired = false;
      let eventsWhileRenewalBusy: string[] = [];

      // The second touch is the renewal inside the commit-time ownership check. While it is in
      // flight, the periodic timer fires; its renewal is queued behind the in-flight one, so no
      // lock scan may begin until that renewal has completed.
      fsProbes.current = {
        readdir: (path) => {
          if (path === lockDir) events.push('scan');
        },
        utimes: async (path) => {
          if (!path.startsWith(lockDir)) return;
          events.push('touch');
          touches += 1;
          if (touches !== 2) return;
          const before = events.length;
          vi.advanceTimersByTime(10_000);
          timerFired = true;
          await delay(30);
          eventsWhileRenewalBusy = events.slice(before);
        },
      };
      try {
        await store.save({ ...snap, revision: 1 });
      } finally {
        fsProbes.current = null;
      }

      expect(timerFired).toBe(true);
      expect(eventsWhileRenewalBusy).toEqual([]);
      expect(events).toContain('touch');
      expect((await store.load())?.revision).toBe(1);
      await expect(stat(lockDir)).rejects.toMatchObject({ code: 'ENOENT' });
    });
  });
});
