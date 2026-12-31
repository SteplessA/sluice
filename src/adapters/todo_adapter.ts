import {
  StorageConflictError, assertIsoTimestamp, assertSafeId, cloneFrozen, clonePlainJson, deepFreeze, isPlainObject,
  isValidDayKey, utcDayKey,
  type ActionExecutionContext, type ActionExecutionResult, type CapabilityProvider,
} from '../index.js';
import type { ActionManifest, EntityRef, EntitySnapshot, Principal } from '../ir.js';
import type { JsonRecordFile, VersionedRecord } from './file_store.js';
import {
  formatWindowKey, isNotifiedOutcome, parseWindowPhase, shouldRearmOpenWindow,
  type ReminderAdvance, type ReminderAttemptOutcome, type ReminderPhase,
} from './reminder_window.js';

export interface TodoRecord {
  readonly id: string;
  readonly ownerId: string;
  title: string;
  done: boolean;
  locked: boolean;
  completedAt: string | null;
  dueAt?: string;
  tags?: string[];
  meta?: { readonly color?: string; readonly priority?: number };
  reminderWindowKey?: string;
  reminderAttemptDay?: string;
}

export interface LocalTodoAdapterOptions {
  readonly file?: JsonRecordFile<TodoRecord>;
  readonly overdueGraceMinutes?: number;
}

type TodoPatch = Partial<Pick<TodoRecord, 'title' | 'done' | 'locked' | 'dueAt'>>;

const ADAPTER_ID = 'local-todo';
const SCOPE = 'local:todo';
const DEFAULT_LEAD_MINUTES = 20;
const DEFAULT_OVERDUE_GRACE_MINUTES = 60;
const MINUTE_MS = 60_000;
const ID_PARAM = { type: 'string', minLength: 1, maxLength: 64 } as const;
const TARGET_TODO = { entityType: 'todo', idParam: 'id' } as const;
const ROLES_ALL = ['owner', 'collaborator', 'observer', 'system'] as const;
const ROLES_MUTATE = ['owner', 'collaborator', 'system'] as const;
const base = { adapterId: ADAPTER_ID, version: '1.0.0', defaultScope: SCOPE } as const;

/** Frozen action contracts served by the local todo adapter. */
const MANIFESTS: readonly ActionManifest[] = deepFreeze<readonly ActionManifest[]>([
  { ...base, actionName: 'todo.list', description: 'List all local todo items owned by the caller', readOnly: true, reversibility: 'reversible', impact: 'low', idempotent: true, params: {}, allowedRoles: ROLES_ALL, requiresApproval: false },
  { ...base, actionName: 'todo.rename', description: 'Rename a todo item', readOnly: false, reversibility: 'reversible', impact: 'low', idempotent: false, targetEntity: TARGET_TODO, params: { id: ID_PARAM, title: { type: 'string', minLength: 1, maxLength: 200 } }, allowedRoles: ROLES_MUTATE, requiresApproval: false, verifyMode: 'present' },
  { ...base, actionName: 'todo.complete', description: 'Mark a todo item as completed', readOnly: false, reversibility: 'compensatable', impact: 'medium', idempotent: false, targetEntity: TARGET_TODO, params: { id: ID_PARAM }, allowedRoles: ['owner', 'system'], requiresApproval: true, verifyMode: 'present' },
  { ...base, actionName: 'todo.delete', description: 'Delete a todo item permanently', readOnly: false, reversibility: 'irreversible', impact: 'high', idempotent: false, targetEntity: TARGET_TODO, params: { id: ID_PARAM }, allowedRoles: ['owner'], requiresApproval: true, verifyMode: 'absent' },
  {
    ...base, actionName: 'todo.create', description: 'Create a new todo item owned by the caller', readOnly: false, reversibility: 'reversible', impact: 'low', idempotent: false,
    targetEntity: { entityType: 'todo', idParam: 'id', mode: 'create' },
    params: {
      id: ID_PARAM, title: { type: 'string', minLength: 1, maxLength: 200 },
      dueAt: { type: 'string', optional: true, minLength: 1, maxLength: 64 },
      tags: { type: 'array', optional: true, maxItems: 8, items: { type: 'string', minLength: 1, maxLength: 32 } },
      meta: { type: 'object', optional: true, maxProperties: 4, fields: { color: { type: 'string', optional: true, maxLength: 32 }, priority: { type: 'integer', optional: true, min: 1, max: 5 } } },
    },
    allowedRoles: ROLES_MUTATE, requiresApproval: false, verifyMode: 'present',
  },
]);

const cloneTodo = (r: TodoRecord): TodoRecord => ({
  ...r,
  ...(r.tags !== undefined ? { tags: [...r.tags] } : {}),
  ...(r.meta !== undefined ? { meta: { ...r.meta } } : {}),
});

function clearReminderFields(r: TodoRecord): TodoRecord {
  const next = { ...r };
  delete next.reminderWindowKey;
  delete next.reminderAttemptDay;
  return next;
}

const todoOccurrenceKey = (r: TodoRecord): string | null => (r.dueAt ? `${r.dueAt.slice(0, 10)}:${r.id}` : null);
const todoRef = (entityId: string): EntityRef => ({ adapterId: ADAPTER_ID, entityType: 'todo', entityId });
const noAdvance = (windowKey: string | null, version: number, occurrenceKey: string | null = null): ReminderAdvance =>
  ({ changed: false, windowKey, version, occurrenceKey });

function validateTags(raw: unknown): string[] {
  if (!Array.isArray(raw) || raw.length > 8 || !raw.every((t) => typeof t === 'string' && t.length >= 1 && t.length <= 32)) {
    throw new Error('Todo tags must be an array of up to 8 strings (1..32 chars)');
  }
  return [...raw];
}

function validateMeta(raw: unknown): { readonly color?: string; readonly priority?: number } {
  if (!isPlainObject(raw) || Object.keys(raw).length > 4) throw new Error('Todo meta must be a plain object with at most 4 properties');
  const { color, priority } = raw;
  if (color !== undefined && (typeof color !== 'string' || color.length > 32)) throw new Error('Todo meta.color must be a string (<= 32 chars)');
  if (priority !== undefined && (!Number.isInteger(priority) || (priority as number) < 1 || (priority as number) > 5)) throw new Error('Todo meta.priority must be an integer 1..5');
  return clonePlainJson(raw) as { readonly color?: string; readonly priority?: number };
}

/** Validates and clones a persisted or imported TodoRecord. */
export function validateTodoRecord(raw: unknown): TodoRecord {
  if (!isPlainObject(raw)) throw new Error('Todo record must be a plain object');
  const id = assertSafeId(raw.id as string, 'todo.id');
  const ownerId = assertSafeId(raw.ownerId as string, 'todo.ownerId');
  if (typeof raw.title !== 'string' || raw.title.trim().length === 0 || raw.title.length > 200) throw new Error('Todo title must be a non-empty string (1..200 chars)');
  if (typeof raw.done !== 'boolean' || typeof raw.locked !== 'boolean') throw new Error('Todo done and locked flags must be booleans');
  const completedAt = raw.completedAt === null ? null : assertIsoTimestamp(raw.completedAt as string, 'todo.completedAt');
  const dueAt = raw.dueAt === undefined ? undefined : assertIsoTimestamp(raw.dueAt as string, 'todo.dueAt');
  const tags = raw.tags === undefined ? undefined : validateTags(raw.tags);
  const meta = raw.meta === undefined ? undefined : validateMeta(raw.meta);
  if (raw.reminderWindowKey !== undefined && (typeof raw.reminderWindowKey !== 'string' || raw.reminderWindowKey.length === 0)) throw new Error('Todo reminderWindowKey must be a non-empty string');
  if (raw.reminderAttemptDay !== undefined && (typeof raw.reminderAttemptDay !== 'string' || !isValidDayKey(raw.reminderAttemptDay))) throw new Error('Todo reminderAttemptDay must be a valid YYYY-MM-DD UTC day key');
  return {
    id, ownerId, title: raw.title, done: raw.done, locked: raw.locked, completedAt,
    ...(dueAt !== undefined ? { dueAt } : {}), ...(tags !== undefined ? { tags } : {}), ...(meta !== undefined ? { meta } : {}),
    ...(raw.reminderWindowKey !== undefined ? { reminderWindowKey: raw.reminderWindowKey } : {}),
    ...(raw.reminderAttemptDay !== undefined ? { reminderAttemptDay: raw.reminderAttemptDay } : {}),
  };
}

/**
 * Local todo external software adapter with optimistic concurrency, atomic JSON
 * persistence, canonical UTC due dates, approval-aware locks, and phased reminders.
 */
export class LocalTodoAdapter implements CapabilityProvider {
  readonly adapterId = ADAPTER_ID;
  /** Updates and deletes compare the stored version with the kernel snapshot before writing. */
  readonly versionGuarantee = { todo: 'native' } as const;
  private readonly todos = new Map<string, TodoRecord>();
  private readonly versions = new Map<string, number>();
  private readonly clock: () => string;
  private readonly file: JsonRecordFile<TodoRecord> | null;
  private readonly overdueGraceMinutes: number;
  private revision = 0;
  private queue: Promise<unknown> = Promise.resolve();
  public executeCount = 0;

  constructor(initial: readonly TodoRecord[] = [], clock: () => string = () => '2026-01-10T08:00:00.000Z', options: LocalTodoAdapterOptions = {}) {
    this.clock = clock;
    this.file = options.file ?? null;
    const grace = options.overdueGraceMinutes ?? DEFAULT_OVERDUE_GRACE_MINUTES;
    if (typeof grace !== 'number' || !Number.isFinite(grace) || grace < 0) throw new RangeError(`Expected non-negative finite overdueGraceMinutes: ${String(grace)}`);
    this.overdueGraceMinutes = grace;
    for (const item of initial) { const clean = cloneTodo(item); this.todos.set(clean.id, clean); this.versions.set(clean.id, 1); }
  }

  static async loadFromFile(file: JsonRecordFile<TodoRecord>, clock?: () => string, options?: Omit<LocalTodoAdapterOptions, 'file'>): Promise<LocalTodoAdapter> {
    const snapshot = await file.load();
    const adapter = new LocalTodoAdapter([], clock, { ...options, file });
    adapter.importRecords(snapshot.records);
    adapter.revision = snapshot.revision;
    return adapter;
  }

  listManifests(): readonly ActionManifest[] { return MANIFESTS; }
  get(id: string): TodoRecord | undefined { const found = this.todos.get(id); return found ? cloneTodo(found) : undefined; }
  getVersion(id: string): number | null { return this.versions.get(id) ?? null; }
  listByOwner(ownerId: string): TodoRecord[] { return [...this.todos.values()].filter((t) => t.ownerId === ownerId).map(cloneTodo); }
  exportRecords(): VersionedRecord<TodoRecord>[] { return [...this.todos.entries()].map(([id, r]) => ({ version: this.versions.get(id) ?? 1, record: cloneTodo(r) })); }

  importRecords(records: readonly VersionedRecord<TodoRecord>[]): void {
    if (!Array.isArray(records)) throw new RangeError('Versioned records must be an array');
    const staged: Array<[string, number, TodoRecord]> = [];
    const seen = new Set<string>();
    for (const entry of records) {
      if (!isPlainObject(entry) || typeof entry.version !== 'number' || !Number.isInteger(entry.version) || entry.version < 0 || !Object.hasOwn(entry, 'record')) {
        throw new RangeError('Invalid versioned todo record envelope');
      }
      const record = validateTodoRecord(entry.record);
      if (seen.has(record.id)) throw new RangeError(`Duplicate todo id in import batch: ${record.id}`);
      seen.add(record.id); staged.push([record.id, entry.version, record]);
    }
    this.todos.clear(); this.versions.clear();
    for (const [id, version, record] of staged) { this.todos.set(id, record); this.versions.set(id, version); }
  }

  externalMutate(id: string, patch: TodoPatch): number {
    const record = this.todos.get(id);
    if (!record) throw new Error(`Todo not found: ${id}`);
    const dueAt = patch.dueAt !== undefined ? assertIsoTimestamp(patch.dueAt, 'dueAt') : record.dueAt;
    const done = patch.done ?? record.done;
    const next: TodoRecord = {
      ...record,
      ...(patch.title !== undefined ? { title: patch.title } : {}),
      ...(patch.locked !== undefined ? { locked: patch.locked } : {}),
      ...(patch.done !== undefined ? { done, completedAt: done ? (record.completedAt ?? this.clock()) : null } : {}),
      ...(dueAt !== undefined ? { dueAt } : {}),
    };
    this.todos.set(id, done || dueAt !== record.dueAt ? clearReminderFields(next) : next);
    return this.bumpVersion(id);
  }

  externalMutatePersisted(id: string, patch: TodoPatch): Promise<number> {
    return this.serialize(() => this.commitChange(id, () => ({ value: this.externalMutate(id, patch), dirty: true })));
  }

  advanceDueReminder(id: string, now: string, leadMinutes = DEFAULT_LEAD_MINUTES, options: { readonly quiet: boolean } = { quiet: false }): Promise<ReminderAdvance> {
    return this.serialize(() => this.commitChange(id, (): { value: ReminderAdvance; dirty: boolean } => {
      const nowMs = Date.parse(assertIsoTimestamp(now, 'now'));
      if (typeof leadMinutes !== 'number' || !Number.isFinite(leadMinutes) || leadMinutes < 0) throw new RangeError(`Expected non-negative finite leadMinutes: ${String(leadMinutes)}`);
      const record = this.todos.get(id);
      if (!record) return { value: noAdvance(null, 0), dirty: false };
      const version = this.versions.get(id) ?? 1;
      const occurrenceKey = todoOccurrenceKey(record);
      const dueMs = record.dueAt ? Date.parse(record.dueAt) : NaN;
      if (record.done || occurrenceKey === null || nowMs > dueMs + this.overdueGraceMinutes * MINUTE_MS) {
        if (record.reminderWindowKey === undefined && record.reminderAttemptDay === undefined) return { value: noAdvance(null, version), dirty: false };
        this.todos.set(id, clearReminderFields(record));
        return { value: { changed: true, windowKey: null, version: this.bumpVersion(id), occurrenceKey: null }, dirty: true };
      }
      if (nowMs < dueMs - leadMinutes * MINUTE_MS) return { value: noAdvance(record.reminderWindowKey ?? null, version), dirty: false };
      const todayUtc = utcDayKey(now);
      const targetPhase: ReminderPhase = options.quiet ? 'quiet' : 'open';
      const currentPhase = parseWindowPhase(record.reminderWindowKey, occurrenceKey);
      const rearm = targetPhase === 'open' && shouldRearmOpenWindow(record.reminderWindowKey, occurrenceKey, todayUtc, record.reminderAttemptDay);
      if (currentPhase !== null && !(currentPhase === 'quiet' && targetPhase === 'open') && !rearm) {
        return { value: noAdvance(record.reminderWindowKey ?? null, version, occurrenceKey), dirty: false };
      }
      const nextWindowKey = formatWindowKey(occurrenceKey, targetPhase);
      const nextRecord: TodoRecord = { ...record, reminderWindowKey: nextWindowKey };
      if (targetPhase === 'open') nextRecord.reminderAttemptDay = todayUtc; else delete nextRecord.reminderAttemptDay;
      this.todos.set(id, nextRecord);
      return { value: { changed: true, windowKey: nextWindowKey, version: this.bumpVersion(id), occurrenceKey }, dirty: true };
    }));
  }

  settleReminderAttempt(id: string, windowKey: string, outcome: ReminderAttemptOutcome, now?: string): Promise<ReminderAdvance> {
    return this.serialize(() => this.commitChange(id, (): { value: ReminderAdvance; dirty: boolean } => {
      const record = this.todos.get(id);
      if (!record) return { value: noAdvance(null, 0), dirty: false };
      const version = this.versions.get(id) ?? 1;
      const occurrenceKey = todoOccurrenceKey(record);
      const currentPhase = occurrenceKey ? parseWindowPhase(record.reminderWindowKey, occurrenceKey) : null;
      if (!occurrenceKey || record.reminderWindowKey !== windowKey || !currentPhase || currentPhase === 'delivered') {
        return { value: noAdvance(record.reminderWindowKey ?? null, version, occurrenceKey), dirty: false };
      }
      if (isNotifiedOutcome(outcome)) {
        const deliveredKey = formatWindowKey(occurrenceKey, 'delivered');
        this.todos.set(id, { ...record, reminderWindowKey: deliveredKey });
        return { value: { changed: true, windowKey: deliveredKey, version: this.bumpVersion(id), occurrenceKey }, dirty: true };
      }
      const attemptDay = utcDayKey(assertIsoTimestamp(now ?? this.clock(), 'now'));
      const dirty = record.reminderAttemptDay !== attemptDay;
      if (dirty) this.todos.set(id, { ...record, reminderAttemptDay: attemptDay });
      return { value: noAdvance(record.reminderWindowKey, version, occurrenceKey), dirty };
    }));
  }

  readEntity(ref: EntityRef, _principal: Principal): EntitySnapshot | null {
    if (ref.adapterId !== ADAPTER_ID || ref.entityType !== 'todo') return null;
    const record = this.todos.get(ref.entityId);
    if (!record) return null;
    return {
      ref: todoRef(record.id), version: this.versions.get(ref.entityId) ?? 1, ownerId: record.ownerId, scope: SCOPE,
      data: {
        id: record.id, title: record.title, done: record.done, locked: record.locked, completedAt: record.completedAt,
        ...(record.dueAt !== undefined ? { dueAt: record.dueAt } : {}),
        ...(record.tags !== undefined ? { tags: [...record.tags] } : {}),
        ...(record.meta !== undefined ? { meta: { ...record.meta } } : {}),
        ...(record.reminderWindowKey !== undefined ? { reminderWindowKey: record.reminderWindowKey } : {}),
        ...(record.reminderAttemptDay !== undefined ? { reminderAttemptDay: record.reminderAttemptDay } : {}),
      },
      observedAt: this.clock(),
    };
  }

  execute(actionName: string, args: Readonly<Record<string, unknown>>, ctx: ActionExecutionContext): Promise<ActionExecutionResult> | ActionExecutionResult {
    if (!this.file) return this.runAction(actionName, args, ctx).result;
    const id = typeof args.id === 'string' ? args.id : '';
    return this.serialize(() => this.commitChange(id, () => {
      const { result, dirty } = this.runAction(actionName, args, ctx);
      return { value: result, dirty };
    })).catch((err: unknown) => (err instanceof StorageConflictError
      ? { ok: false, errorCode: 'TODO_STORAGE_CONFLICT', errorMessage: 'Todo state changed on disk or the record file stayed locked; reload and retry' }
      : { ok: false, errorCode: 'TODO_PERSISTENCE_FAILED', errorMessage: 'Todo state could not be persisted' }));
  }

  private runAction(actionName: string, args: Readonly<Record<string, unknown>>, ctx: ActionExecutionContext): { result: ActionExecutionResult; dirty: boolean } {
    this.executeCount += 1;
    const fail = (errorCode: string, errorMessage: string) => ({ result: { ok: false, errorCode, errorMessage }, dirty: false });
    if (actionName === 'todo.list') return { result: { ok: true, data: cloneFrozen({ items: this.listByOwner(ctx.principal.id) }) }, dirty: false };
    if (!ctx.permitId || ctx.verifyPermit?.() !== true) return fail('MISSING_PERMIT', 'Todo adapter applies mutations only with a verified kernel permit');
    const id = typeof args.id === 'string' ? args.id : '';
    const record = this.todos.get(id);
    if (actionName === 'todo.create') {
      if (record) return fail('TODO_ALREADY_EXISTS', `Todo already exists: ${id}`);
      let dueAt: string | undefined;
      if (args.dueAt !== undefined) {
        try { dueAt = assertIsoTimestamp(args.dueAt as string, 'dueAt'); } catch { return fail('TODO_INVALID_DUE_AT', `Expected canonical UTC ISO dueAt: ${String(args.dueAt)}`); }
      }
      const tags = Array.isArray(args.tags) ? [...(args.tags as string[])] : [];
      const meta = typeof args.meta === 'object' && args.meta !== null ? { ...(args.meta as object) } : {};
      this.todos.set(id, {
        id, ownerId: ctx.principal.id, title: String(args.title), done: false, locked: false, completedAt: null,
        ...(dueAt !== undefined ? { dueAt } : {}), ...(tags.length > 0 ? { tags } : {}), ...(Object.keys(meta).length > 0 ? { meta } : {}),
      });
      this.versions.set(id, 1);
      return { result: { ok: true, affectedRef: todoRef(id), afterVersion: 1, data: cloneFrozen({ id, version: 1 }) }, dirty: true };
    }
    if (record && record.ownerId !== ctx.principal.id && ctx.delegationId === undefined) return fail('TODO_OWNER_MISMATCH', 'Todo belongs to another owner; delegated calls carry a delegationId');
    if (actionName !== 'todo.rename' && actionName !== 'todo.complete' && actionName !== 'todo.delete') return fail('UNKNOWN_ACTION', `Unknown action: ${actionName}`);
    if (!record) return fail('TODO_NOT_FOUND', `Todo not found: ${id}`);
    if (record.locked && !ctx.proposalId) return fail('TODO_LOCKED', 'Todo is locked; explicit owner confirmation is required');
    const expected = ctx.targetSnapshot?.version;
    const actual = this.versions.get(id) ?? 1;
    if (expected === undefined || expected !== actual) return fail('TODO_VERSION_CONFLICT', `Version conflict: expected ${String(expected)}, current ${actual}`);
    if (actionName === 'todo.delete') {
      this.todos.delete(id); this.versions.delete(id);
      return { result: { ok: true, affectedRef: todoRef(id), afterVersion: null }, dirty: true };
    }
    this.todos.set(id, actionName === 'todo.rename' ? { ...record, title: String(args.title) } : { ...clearReminderFields(record), done: true, completedAt: ctx.now });
    const version = this.bumpVersion(id);
    return { result: { ok: true, affectedRef: todoRef(id), afterVersion: version, data: cloneFrozen({ id, version }) }, dirty: true };
  }

  private bumpVersion(id: string): number {
    const version = (this.versions.get(id) ?? 1) + 1;
    this.versions.set(id, version);
    return version;
  }

  private async commitChange<T>(id: string, mutate: () => { value: T; dirty: boolean }): Promise<T> {
    const prevRecord = this.todos.get(id);
    const prevCopy = prevRecord ? cloneTodo(prevRecord) : undefined;
    const prevVersion = this.versions.get(id);
    const rollback = (): void => {
      if (prevCopy === undefined) this.todos.delete(id); else this.todos.set(id, prevCopy);
      if (prevVersion === undefined) this.versions.delete(id); else this.versions.set(id, prevVersion);
    };
    const { value, dirty } = mutate();
    if (!dirty || !this.file) return value;
    try {
      this.revision = (await this.file.save(this.exportRecords(), this.revision)).revision;
      return value;
    } catch (err) {
      rollback();
      throw err;
    }
  }

  private serialize<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.queue.then(fn);
    this.queue = run.catch(() => undefined);
    return run;
  }
}
