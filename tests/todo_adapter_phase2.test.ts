import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { JsonRecordFile, type VersionedRecord } from '../src/adapters/file_store.js';
import {
  LocalTodoAdapter,
  validateTodoRecord,
  type LocalTodoAdapterOptions,
  type TodoRecord,
} from '../src/adapters/todo_adapter.js';
import {
  Sluice,
  type ActionExecutionContext,
  type ActionExecutionResult,
  type ActionRequestEvent,
  type Principal,
  type ProposalDecisionEvent,
} from '../src/index.js';

const ALICE: Principal = { id: 'alice', role: 'owner', scopes: ['local:todo'] };

function makeTodo(overrides: Partial<TodoRecord> & Pick<TodoRecord, 'id' | 'title'>): TodoRecord {
  return {
    ownerId: ALICE.id,
    done: false,
    locked: false,
    completedAt: null,
    ...overrides,
  };
}

function makeCtx(overrides: Partial<ActionExecutionContext> = {}): ActionExecutionContext {
  return {
    principal: ALICE,
    permitId: 'permit-1',
    proposalId: null,
    manifestVersion: '1.0.0',
    targetSnapshot: null,
    now: '2026-01-10T08:30:00.000Z',
    verifyPermit: () => true,
    ...overrides,
  };
}

let eventSeq = 0;
function requestEvent(
  overrides: Partial<ActionRequestEvent> & Pick<ActionRequestEvent, 'adapterId' | 'actionName' | 'args'>,
): ActionRequestEvent {
  eventSeq += 1;
  return {
    kind: 'action.request',
    eventId: `evt_t4_${eventSeq}`,
    idempotencyKey: `idem_t4_${eventSeq}`,
    occurredAt: '2026-01-10T08:30:00.000Z',
    source: 'test',
    principal: ALICE,
    ...overrides,
  };
}

function decisionEvent(proposalId: string, overrides: Partial<ProposalDecisionEvent> = {}): ProposalDecisionEvent {
  eventSeq += 1;
  return {
    kind: 'proposal.decision',
    eventId: `evt_t4_${eventSeq}`,
    idempotencyKey: `idem_t4_${eventSeq}`,
    occurredAt: '2026-01-10T08:35:00.000Z',
    source: 'test',
    principal: ALICE,
    proposalId,
    decision: 'approve',
    ...overrides,
  };
}

async function withTempDir<T>(prefix: string, fn: (dir: string) => Promise<T>): Promise<T> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  try {
    return await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

describe('LocalTodoAdapter durable extensions', () => {
  it('preserves backward-compatible constructor, synchronous in-memory execute, listByOwner, getVersion, and externalMutate', () => {
    const adapter = new LocalTodoAdapter([makeTodo({ id: 't1', title: 'Initial' })]);
    expect(adapter.getVersion('t1')).toBe(1);
    expect(adapter.getVersion('missing')).toBeNull();
    expect(adapter.listByOwner(ALICE.id).map((t) => t.id)).toEqual(['t1']);

    // Synchronous execute without a configured file returns a plain ActionExecutionResult.
    const syncRes = adapter.execute('todo.rename', { id: 't1', title: 'Renamed sync' }, makeCtx({
      targetSnapshot: adapter.readEntity({ adapterId: 'local-todo', entityType: 'todo', entityId: 't1' }, ALICE),
    }));
    expect(syncRes instanceof Promise).toBe(false);
    expect((syncRes as ActionExecutionResult).ok).toBe(true);
    expect(adapter.getVersion('t1')).toBe(2);

    const v3 = adapter.externalMutate('t1', { title: 'Edited out of band', dueAt: '2026-01-10T09:00:00.000Z' });
    expect(v3).toBe(3);
    expect(adapter.get('t1')?.title).toBe('Edited out of band');
    expect(adapter.get('t1')?.dueAt).toBe('2026-01-10T09:00:00.000Z');
  });

  it('preserves exact versions across exportRecords and importRecords and rejects malformed batches atomically', () => {
    const source = new LocalTodoAdapter([
      makeTodo({ id: 't1', title: 'Alpha', tags: ['work'], meta: { color: 'blue', priority: 2 }, dueAt: '2026-01-10T09:00:00.000Z' }),
      makeTodo({ id: 't2', title: 'Beta' }),
    ]);
    source.externalMutate('t1', { title: 'Alpha v2' });
    source.externalMutate('t1', { locked: true });

    const exported: VersionedRecord<TodoRecord>[] = source.exportRecords();
    expect(exported.map((e) => [e.record.id, e.version])).toEqual([
      ['t1', 3],
      ['t2', 1],
    ]);

    const restored = new LocalTodoAdapter();
    restored.importRecords(exported);
    expect(restored.exportRecords()).toEqual(exported);
    expect(restored.getVersion('t1')).toBe(3);
    expect(restored.getVersion('t2')).toBe(1);

    // Returned records are isolated clones.
    exported[0]!.record.title = 'Mutated caller copy';
    expect(restored.get('t1')?.title).toBe('Alpha v2');

    const malformedBatches: unknown[] = [
      'not-an-array',
      [{ version: -1, record: makeTodo({ id: 'x', title: 'Bad version' }) }],
      [{ version: 1.5, record: makeTodo({ id: 'x', title: 'Float version' }) }],
      [{ version: 1 }],
      [{ version: 1, record: { id: '', ownerId: 'alice', title: 'Missing id', done: false, locked: false, completedAt: null } }],
      [{ version: 1, record: { ...makeTodo({ id: 'x', title: 'Bad dueAt' }), dueAt: '2026-01-10' } }],
      [{ version: 1, record: { ...makeTodo({ id: 'x', title: 'Bad day' }), reminderAttemptDay: '2026-02-30' } }],
      [
        { version: 1, record: makeTodo({ id: 'dup', title: 'One' }) },
        { version: 2, record: makeTodo({ id: 'dup', title: 'Two' }) },
      ],
    ];

    for (const bad of malformedBatches) {
      expect(() => restored.importRecords(bad as VersionedRecord<TodoRecord>[])).toThrow();
    }
    // Existing state stays intact after rejected imports.
    expect(restored.getVersion('t1')).toBe(3);
    expect(restored.getVersion('t2')).toBe(1);
  });

  it('rejects mutations when the execution context omits verifyPermit', async () => {
    const adapter = new LocalTodoAdapter([makeTodo({ id: 't1', title: 'Original' })]);
    const result = await adapter.execute('todo.rename', { id: 't1', title: 'Renamed' }, makeCtx({ verifyPermit: undefined }));
    expect(result).toMatchObject({ ok: false, errorCode: 'MISSING_PERMIT' });
    expect(adapter.get('t1')?.title).toBe('Original');
  });

  it('validates canonical UTC dueAt on todo.create and returns TODO_INVALID_DUE_AT for non-canonical values', async () => {
    const adapter = new LocalTodoAdapter();
    const baseCreateCtx = makeCtx();

    const valid = await adapter.execute(
      'todo.create',
      { id: 't-utc', title: 'Canonical due date', dueAt: '2026-01-10T09:00:00.000Z' },
      baseCreateCtx,
    );
    expect(valid).toMatchObject({ ok: true, afterVersion: 1 });
    expect(adapter.get('t-utc')?.dueAt).toBe('2026-01-10T09:00:00.000Z');
    expect(
      adapter.readEntity({ adapterId: 'local-todo', entityType: 'todo', entityId: 't-utc' }, ALICE)?.data.dueAt,
    ).toBe('2026-01-10T09:00:00.000Z');

    for (const badDueAt of ['2026-01-10', '2026-01-10T17:00:00+08:00', '2026-02-30T00:00:00.000Z']) {
      const id = `bad-${badDueAt.replace(/[^0-9a-z]/gi, '_')}`;
      const rejected = await adapter.execute('todo.create', { id, title: 'Bad due', dueAt: badDueAt }, baseCreateCtx);
      expect(rejected).toMatchObject({ ok: false, errorCode: 'TODO_INVALID_DUE_AT' });
      expect(adapter.get(id)).toBeUndefined();
    }

    // End-to-end through Sluice surfaces HANDOVER / TODO_INVALID_DUE_AT without creating the entity.
    const kernel = await Sluice.create({ providers: [adapter], clock: () => '2026-01-10T08:30:00.000Z' });
    const run = await kernel.ingest(
      requestEvent({
        adapterId: 'local-todo',
        actionName: 'todo.create',
        args: { id: 't-kernel-bad', title: 'Bad via kernel', dueAt: '2026-01-10T17:00:00+08:00' },
      }),
    );
    expect(run.terminal).toBe('HANDOVER');
    expect(run.code).toBe('TODO_INVALID_DUE_AT');
    expect(adapter.get('t-kernel-bad')).toBeUndefined();
  });

  it('transitions due reminders quiet -> open -> delivered and clears past dueAt + overdueGraceMinutes', async () => {
    const dueAt = '2026-01-11T00:10:00.000Z';
    const adapter = new LocalTodoAdapter([
      makeTodo({ id: 't-midnight', title: 'Cross-midnight task', dueAt }),
    ]);

    // Outside default 20-minute lead window -> unchanged.
    const tooEarly = await adapter.advanceDueReminder('t-midnight', '2026-01-10T23:49:00.000Z', 20, { quiet: true });
    expect(tooEarly).toEqual({ changed: false, windowKey: null, version: 1, occurrenceKey: null });

    // Inside lead window during quiet hours -> :quiet, version 1 -> 2.
    const quietAdv = await adapter.advanceDueReminder('t-midnight', '2026-01-10T23:50:00.000Z', 20, { quiet: true });
    expect(quietAdv).toEqual({
      changed: true,
      windowKey: '2026-01-11:t-midnight:quiet',
      version: 2,
      occurrenceKey: '2026-01-11:t-midnight',
    });
    expect(
      adapter.readEntity({ adapterId: 'local-todo', entityType: 'todo', entityId: 't-midnight' }, ALICE)?.data
        .reminderWindowKey,
    ).toBe('2026-01-11:t-midnight:quiet');

    // Repeated quiet tick -> unchanged.
    const stillQuiet = await adapter.advanceDueReminder('t-midnight', '2026-01-10T23:55:00.000Z', 20, { quiet: true });
    expect(stillQuiet.changed).toBe(false);
    expect(stillQuiet.version).toBe(2);

    // Deferred quiet outcome records attempt day without bumping version.
    const quietSettle = await adapter.settleReminderAttempt(
      't-midnight',
      quietAdv.windowKey!,
      { terminal: 'SILENT', code: 'QUIET_HOURS' },
      '2026-01-10T23:55:00.000Z',
    );
    expect(quietSettle).toEqual({
      changed: false,
      windowKey: '2026-01-11:t-midnight:quiet',
      version: 2,
      occurrenceKey: '2026-01-11:t-midnight',
    });
    expect(adapter.get('t-midnight')?.reminderAttemptDay).toBe('2026-01-10');

    // Window opens on next UTC day -> :open, version 2 -> 3.
    const openAdv = await adapter.advanceDueReminder('t-midnight', '2026-01-11T00:00:00.000Z', 20, { quiet: false });
    expect(openAdv).toEqual({
      changed: true,
      windowKey: '2026-01-11:t-midnight:open',
      version: 3,
      occurrenceKey: '2026-01-11:t-midnight',
    });
    expect(adapter.get('t-midnight')?.reminderAttemptDay).toBe('2026-01-11');

    // Notified outcome transitions :open -> :delivered and bumps version 3 -> 4.
    const delivered = await adapter.settleReminderAttempt(
      't-midnight',
      openAdv.windowKey!,
      { terminal: 'COMMIT', code: 'OBSERVATION_NOTIFIED' },
      '2026-01-11T00:00:00.000Z',
    );
    expect(delivered).toEqual({
      changed: true,
      windowKey: '2026-01-11:t-midnight:delivered',
      version: 4,
      occurrenceKey: '2026-01-11:t-midnight',
    });

    // Within default 60-minute overdue grace (due 00:10, grace until 01:10): stays delivered, unchanged.
    const withinGrace = await adapter.advanceDueReminder('t-midnight', '2026-01-11T01:10:00.000Z');
    expect(withinGrace).toEqual({
      changed: false,
      windowKey: '2026-01-11:t-midnight:delivered',
      version: 4,
      occurrenceKey: '2026-01-11:t-midnight',
    });

    // Past dueAt + overdueGraceMinutes (01:10:01): clears reminderWindowKey and reminderAttemptDay, bumps version 4 -> 5.
    const expired = await adapter.advanceDueReminder('t-midnight', '2026-01-11T01:10:01.000Z');
    expect(expired).toEqual({ changed: true, windowKey: null, version: 5, occurrenceKey: null });
    expect(adapter.get('t-midnight')?.reminderWindowKey).toBeUndefined();
    expect(adapter.get('t-midnight')?.reminderAttemptDay).toBeUndefined();
  });

  it('re-arms an open window across UTC midnight within overdueGraceMinutes, settles DUPLICATE_REPORT, and respects custom grace', async () => {
    // Due at 2026-01-10T23:55:00.000Z with default 60-minute grace (until 2026-01-11T00:55:00.000Z).
    const adapter = new LocalTodoAdapter([
      makeTodo({ id: 't-rollover', title: 'Rollover task', dueAt: '2026-01-10T23:55:00.000Z' }),
    ]);

    const openDay1 = await adapter.advanceDueReminder('t-rollover', '2026-01-10T23:50:00.000Z', 20, { quiet: false });
    expect(openDay1).toEqual({
      changed: true,
      windowKey: '2026-01-10:t-rollover:open',
      version: 2,
      occurrenceKey: '2026-01-10:t-rollover',
    });

    await adapter.settleReminderAttempt(
      't-rollover',
      openDay1.windowKey!,
      { terminal: 'SILENT', code: 'INTERRUPTION_BUDGET_EXHAUSTED' },
      '2026-01-10T23:50:00.000Z',
    );

    // Same UTC day: no re-arm.
    const sameDay = await adapter.advanceDueReminder('t-rollover', '2026-01-10T23:59:00.000Z');
    expect(sameDay).toEqual({
      changed: false,
      windowKey: '2026-01-10:t-rollover:open',
      version: 2,
      occurrenceKey: '2026-01-10:t-rollover',
    });

    // Next UTC day (00:05 UTC, still within 60m overdue grace): re-arms :open with fresh version 3.
    const day2 = await adapter.advanceDueReminder('t-rollover', '2026-01-11T00:05:00.000Z');
    expect(day2).toEqual({
      changed: true,
      windowKey: '2026-01-10:t-rollover:open',
      version: 3,
      occurrenceKey: '2026-01-10:t-rollover',
    });
    expect(adapter.get('t-rollover')?.reminderAttemptDay).toBe('2026-01-11');

    // Delivered window does not re-arm on further ticks within grace.
    const delivered = await adapter.settleReminderAttempt(
      't-rollover',
      day2.windowKey!,
      { terminal: 'COMMIT', code: 'OBSERVATION_NOTIFIED' },
      '2026-01-11T00:05:00.000Z',
    );
    expect(delivered.changed).toBe(true);
    expect(delivered.version).toBe(4);
    const afterDelivered = await adapter.advanceDueReminder('t-rollover', '2026-01-11T00:30:00.000Z');
    expect(afterDelivered).toEqual({
      changed: false,
      windowKey: '2026-01-10:t-rollover:delivered',
      version: 4,
      occurrenceKey: '2026-01-10:t-rollover',
    });

    // SILENT / DUPLICATE_REPORT also settles :open -> :delivered.
    const dupAdapter = new LocalTodoAdapter([
      makeTodo({ id: 't-dup', title: 'Duplicate report task', dueAt: '2026-01-10T09:00:00.000Z' }),
    ]);
    const dupOpen = await dupAdapter.advanceDueReminder('t-dup', '2026-01-10T08:50:00.000Z');
    const dupDelivered = await dupAdapter.settleReminderAttempt(
      't-dup',
      dupOpen.windowKey!,
      { terminal: 'SILENT', code: 'DUPLICATE_REPORT' },
      '2026-01-10T08:50:00.000Z',
    );
    expect(dupDelivered).toEqual({
      changed: true,
      windowKey: '2026-01-10:t-dup:delivered',
      version: 3,
      occurrenceKey: '2026-01-10:t-dup',
    });

    // Custom overdueGraceMinutes (15m): eligible at 09:15:00.000Z, cleared at 09:15:01.000Z.
    const graceAdapter = new LocalTodoAdapter(
      [makeTodo({ id: 't-grace', title: 'Grace boundary', dueAt: '2026-01-10T09:00:00.000Z' })],
      undefined,
      { overdueGraceMinutes: 15 } satisfies LocalTodoAdapterOptions,
    );
    const atBoundary = await graceAdapter.advanceDueReminder('t-grace', '2026-01-10T09:15:00.000Z');
    expect(atBoundary.changed).toBe(true);
    expect(atBoundary.windowKey).toBe('2026-01-10:t-grace:open');
    const pastBoundary = await graceAdapter.advanceDueReminder('t-grace', '2026-01-10T09:15:01.000Z');
    expect(pastBoundary).toEqual({ changed: true, windowKey: null, version: 3, occurrenceKey: null });
    expect(graceAdapter.get('t-grace')?.reminderWindowKey).toBeUndefined();
    expect(graceAdapter.get('t-grace')?.reminderAttemptDay).toBeUndefined();
  });

  it('clears reminderWindowKey on todo.complete, todo.delete, external done, and dueAt change while keeping it on title edits', async () => {
    const adapter = new LocalTodoAdapter([
      makeTodo({ id: 't-complete', title: 'Complete me', dueAt: '2026-01-10T09:00:00.000Z' }),
      makeTodo({ id: 't-delete', title: 'Delete me', dueAt: '2026-01-10T09:00:00.000Z' }),
      makeTodo({ id: 't-resched', title: 'Move due date', dueAt: '2026-01-10T09:00:00.000Z' }),
      makeTodo({ id: 't-ext-done', title: 'Done outside', dueAt: '2026-01-10T09:00:00.000Z' }),
      makeTodo({ id: 't-title', title: 'Keep reminder', dueAt: '2026-01-10T09:00:00.000Z' }),
    ]);

    for (const id of ['t-complete', 't-delete', 't-resched', 't-ext-done', 't-title']) {
      const adv = await adapter.advanceDueReminder(id, '2026-01-10T08:50:00.000Z');
      expect(adv.changed).toBe(true);
    }

    // Title edit preserves reminder state.
    adapter.externalMutate('t-title', { title: 'Still reminding' });
    expect(adapter.get('t-title')?.reminderWindowKey).toBe('2026-01-10:t-title:open');
    expect(adapter.get('t-title')?.reminderAttemptDay).toBe('2026-01-10');

    // dueAt change clears reminder state.
    adapter.externalMutate('t-resched', { dueAt: '2026-01-12T09:00:00.000Z' });
    expect(adapter.get('t-resched')?.reminderWindowKey).toBeUndefined();
    expect(adapter.get('t-resched')?.reminderAttemptDay).toBeUndefined();

    // External done: true clears reminder state.
    adapter.externalMutate('t-ext-done', { done: true });
    expect(adapter.get('t-ext-done')?.reminderWindowKey).toBeUndefined();
    expect(adapter.get('t-ext-done')?.reminderAttemptDay).toBeUndefined();

    // todo.complete clears reminder state.
    const completeSnap = adapter.readEntity({ adapterId: 'local-todo', entityType: 'todo', entityId: 't-complete' }, ALICE);
    const completeRes = await adapter.execute('todo.complete', { id: 't-complete' }, makeCtx({ targetSnapshot: completeSnap }));
    expect(completeRes).toMatchObject({ ok: true });
    expect(adapter.get('t-complete')?.done).toBe(true);
    expect(adapter.get('t-complete')?.reminderWindowKey).toBeUndefined();
    expect(adapter.get('t-complete')?.reminderAttemptDay).toBeUndefined();

    // todo.delete removes the record and its reminder state.
    const deleteSnap = adapter.readEntity({ adapterId: 'local-todo', entityType: 'todo', entityId: 't-delete' }, ALICE);
    const deleteRes = await adapter.execute('todo.delete', { id: 't-delete' }, makeCtx({ targetSnapshot: deleteSnap }));
    expect(deleteRes).toMatchObject({ ok: true, afterVersion: null });
    expect(adapter.get('t-delete')).toBeUndefined();
  });

  it('enforces approval-aware lock: direct calls return TODO_LOCKED while confirmed proposals apply rename, complete, and delete', async () => {
    const adapter = new LocalTodoAdapter([
      makeTodo({ id: 't-locked-1', title: 'Locked rename', locked: true }),
      makeTodo({ id: 't-locked-2', title: 'Locked complete', locked: true }),
      makeTodo({ id: 't-locked-3', title: 'Locked delete', locked: true }),
    ]);

    const snap1 = adapter.readEntity({ adapterId: 'local-todo', entityType: 'todo', entityId: 't-locked-1' }, ALICE);
    const directRename = await adapter.execute('todo.rename', { id: 't-locked-1', title: 'Blocked' }, makeCtx({ targetSnapshot: snap1, proposalId: null }));
    expect(directRename).toMatchObject({ ok: false, errorCode: 'TODO_LOCKED' });

    const confirmedRename = await adapter.execute('todo.rename', { id: 't-locked-1', title: 'Approved rename' }, makeCtx({ targetSnapshot: snap1, proposalId: 'prop-1' }));
    expect(confirmedRename).toMatchObject({ ok: true, afterVersion: 2 });
    expect(adapter.get('t-locked-1')?.title).toBe('Approved rename');

    // End-to-end through Sluice for complete and delete on locked todos.
    const kernel = await Sluice.create({ providers: [adapter], clock: () => '2026-01-10T08:30:00.000Z' });

    const reqComplete = await kernel.ingest(requestEvent({ adapterId: 'local-todo', actionName: 'todo.complete', args: { id: 't-locked-2' } }));
    expect(reqComplete.terminal).toBe('DEFERRED');
    const digest2 = kernel.getPendingProposals(ALICE).find((p) => p.id === reqComplete.proposalId)!.proposalDigest;
    const appComplete = await kernel.ingest(decisionEvent(reqComplete.proposalId!, { expectedDigest: digest2 }));
    expect(appComplete.terminal).toBe('COMMIT');
    expect(appComplete.code).toBe('PROPOSAL_EXECUTED');
    expect(adapter.get('t-locked-2')?.done).toBe(true);

    const reqDelete = await kernel.ingest(requestEvent({ adapterId: 'local-todo', actionName: 'todo.delete', args: { id: 't-locked-3' } }));
    expect(reqDelete.terminal).toBe('DEFERRED');
    const digest3 = kernel.getPendingProposals(ALICE).find((p) => p.id === reqDelete.proposalId)!.proposalDigest;
    const appDelete = await kernel.ingest(decisionEvent(reqDelete.proposalId!, { expectedDigest: digest3 }));
    expect(appDelete.terminal).toBe('COMMIT');
    expect(appDelete.code).toBe('PROPOSAL_EXECUTED');
    expect(adapter.get('t-locked-3')).toBeUndefined();
  });

  it('persists every mutation, externalMutatePersisted, and reminder transition through JsonRecordFile and rolls back on save failure', async () => {
    await withTempDir('wk-todo-p2-', async (dir) => {
      const filePath = join(dir, 'todos.json');
      const file = new JsonRecordFile<TodoRecord>(filePath, validateTodoRecord);
      const adapter = await LocalTodoAdapter.loadFromFile(file, () => '2026-01-10T08:30:00.000Z');

      // todo.create persists asynchronously.
      const createPromise = adapter.execute(
        'todo.create',
        { id: 't1', title: 'Durable todo', dueAt: '2026-01-10T09:00:00.000Z' },
        makeCtx(),
      );
      expect(createPromise instanceof Promise).toBe(true);
      expect(await createPromise).toMatchObject({ ok: true, afterVersion: 1 });

      // externalMutatePersisted bumps version and writes to disk.
      const extVer = await adapter.externalMutatePersisted('t1', { title: 'Externally updated' });
      expect(extVer).toBe(2);

      // advanceDueReminder + settleReminderAttempt persist windowKey and versions.
      const adv = await adapter.advanceDueReminder('t1', '2026-01-10T08:50:00.000Z');
      expect(adv).toMatchObject({ changed: true, version: 3, windowKey: '2026-01-10:t1:open' });
      const settled = await adapter.settleReminderAttempt(
        't1',
        adv.windowKey!,
        { terminal: 'COMMIT', code: 'OBSERVATION_NOTIFIED' },
        '2026-01-10T08:50:00.000Z',
      );
      expect(settled).toMatchObject({ changed: true, version: 4, windowKey: '2026-01-10:t1:delivered' });

      // Restart via loadFromFile restores exact records and versions.
      const reloadedFile = new JsonRecordFile<TodoRecord>(filePath, validateTodoRecord);
      const reloaded = await LocalTodoAdapter.loadFromFile(reloadedFile, () => '2026-01-10T08:55:00.000Z');
      expect(reloaded.getVersion('t1')).toBe(4);
      expect(reloaded.get('t1')).toEqual(adapter.get('t1'));

      // Simulate disk revision conflict via a stale second adapter sharing the same file.
      const staleFile = new JsonRecordFile<TodoRecord>(filePath, validateTodoRecord);
      const staleAdapter = new LocalTodoAdapter([makeTodo({ id: 't1', title: 'Before failure' })], undefined, {
        file: staleFile,
      });

      // todo.rename fails save -> rolls back title and version, returns TODO_PERSISTENCE_FAILED.
      const renameSnap = staleAdapter.readEntity({ adapterId: 'local-todo', entityType: 'todo', entityId: 't1' }, ALICE);
      const failedRename = await staleAdapter.execute(
        'todo.rename',
        { id: 't1', title: 'Should roll back' },
        makeCtx({ targetSnapshot: renameSnap }),
      );
      expect(failedRename).toMatchObject({ ok: false, errorCode: 'TODO_STORAGE_CONFLICT' });
      expect(staleAdapter.get('t1')?.title).toBe('Before failure');
      expect(staleAdapter.getVersion('t1')).toBe(1);

      // todo.complete fails save -> rolls back done, completedAt, reminderWindowKey, and version.
      const completeTarget = new LocalTodoAdapter(
        [{
          ...makeTodo({ id: 't1', title: 'Before failure', dueAt: '2026-01-10T09:00:00.000Z' }),
          reminderWindowKey: '2026-01-10:t1:open',
          reminderAttemptDay: '2026-01-10',
        }],
        undefined,
        { file: staleFile },
      );
      const failedComplete = await completeTarget.execute('todo.complete', { id: 't1' }, makeCtx({ targetSnapshot: renameSnap }));
      expect(failedComplete).toMatchObject({ ok: false, errorCode: 'TODO_STORAGE_CONFLICT' });
      expect(completeTarget.get('t1')?.done).toBe(false);
      expect(completeTarget.get('t1')?.reminderWindowKey).toBe('2026-01-10:t1:open');
      expect(completeTarget.getVersion('t1')).toBe(1);

      // todo.delete fails save -> rolls back deleted record and version, returns TODO_PERSISTENCE_FAILED.
      const failedDelete = await staleAdapter.execute('todo.delete', { id: 't1' }, makeCtx({ targetSnapshot: renameSnap }));
      expect(failedDelete).toMatchObject({ ok: false, errorCode: 'TODO_STORAGE_CONFLICT' });
      expect(staleAdapter.get('t1')?.title).toBe('Before failure');
      expect(staleAdapter.getVersion('t1')).toBe(1);

      // todo.create fails save -> rolls back created record and version, returns TODO_PERSISTENCE_FAILED.
      const failedCreate = await staleAdapter.execute('todo.create', { id: 't2', title: 'Roll back create' }, makeCtx());
      expect(failedCreate).toMatchObject({ ok: false, errorCode: 'TODO_STORAGE_CONFLICT' });
      expect(staleAdapter.get('t2')).toBeUndefined();
      expect(staleAdapter.getVersion('t2')).toBeNull();

      // externalMutatePersisted fails save -> rolls back record and version and rejects.
      await expect(staleAdapter.externalMutatePersisted('t1', { title: 'Roll back ext' })).rejects.toThrow();
      expect(staleAdapter.get('t1')?.title).toBe('Before failure');
      expect(staleAdapter.getVersion('t1')).toBe(1);

      // advanceDueReminder fails save -> rolls back reminderWindowKey, reminderAttemptDay, and version.
      const reminderTarget = new LocalTodoAdapter(
        [makeTodo({ id: 't1', title: 'Before failure', dueAt: '2026-01-10T09:00:00.000Z' })],
        undefined,
        { file: staleFile },
      );
      await expect(reminderTarget.advanceDueReminder('t1', '2026-01-10T08:50:00.000Z')).rejects.toThrow();
      expect(reminderTarget.get('t1')?.reminderWindowKey).toBeUndefined();
      expect(reminderTarget.get('t1')?.reminderAttemptDay).toBeUndefined();
      expect(reminderTarget.getVersion('t1')).toBe(1);

      // On-disk file remains untouched at reloaded's committed state (4 writes: create, ext, advance, settle).
      const onDisk = await reloadedFile.load();
      expect(onDisk.revision).toBe(4);
      expect(onDisk.records).toEqual(adapter.exportRecords());
    });
  });
});
