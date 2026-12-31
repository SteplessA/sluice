import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  buildReminderIdempotencyKey,
  buildReminderReportKey,
  formatWindowKey,
  isNotifiedOutcome,
  parseWindowPhase,
  shouldRearmOpenWindow,
  type ReminderAdvance,
  type ReminderAttemptOutcome,
  type ReminderPhase,
} from '../src/adapters/reminder_window.js';
import { assertSafeId } from '../src/index.js';

describe('reminder-window key grammar', () => {
  it('formats phased window keys and parses matching phases accurately', () => {
    expect(formatWindowKey('2026-09-01:2:1', 'quiet')).toBe('2026-09-01:2:1:quiet');
    expect(formatWindowKey('2026-09-01:2:1', 'open')).toBe('2026-09-01:2:1:open');
    expect(formatWindowKey('2026-09-01:2:1', 'delivered')).toBe('2026-09-01:2:1:delivered');
    expect(formatWindowKey('2026-09-01:t1', 'open')).toBe('2026-09-01:t1:open');

    const phases: readonly ReminderPhase[] = ['quiet', 'open', 'delivered'];
    for (const phase of phases) {
      const key = formatWindowKey('2026-09-01:2:1', phase);
      expect(parseWindowPhase(key, '2026-09-01:2:1')).toBe(phase);
    }

    // Mismatched occurrence, partial prefix, unknown phase, missing window, and empty occurrence yield null.
    expect(parseWindowPhase(undefined, '2026-09-01:2:1')).toBeNull();
    expect(parseWindowPhase('', '2026-09-01:2:1')).toBeNull();
    expect(parseWindowPhase('2026-09-02:2:1:quiet', '2026-09-01:2:1')).toBeNull();
    expect(parseWindowPhase('2026-09-01:2:10:quiet', '2026-09-01:2:1')).toBeNull();
    expect(parseWindowPhase('2026-09-01:2:1', '2026-09-01:2:1')).toBeNull();
    expect(parseWindowPhase('2026-09-01:2:1:', '2026-09-01:2:1')).toBeNull();
    expect(parseWindowPhase('2026-09-01:2:1:pending', '2026-09-01:2:1')).toBeNull();
    expect(parseWindowPhase('2026-09-01:2:1:QUIET', '2026-09-01:2:1')).toBeNull();
    expect(parseWindowPhase('2026-09-01:2:1:quiet:extra', '2026-09-01:2:1')).toBeNull();
    expect(parseWindowPhase(':quiet', '')).toBeNull();
  });

  it('builds occurrence-stable report keys with no phase suffix', () => {
    const courseReportKey = buildReminderReportKey('campus-course', 'course', 'cs101', '2026-09-01:2:1');
    expect(courseReportKey).toBe('campus-course:course:cs101:2026-09-01:2:1');
    expect(courseReportKey.endsWith(':quiet')).toBe(false);
    expect(courseReportKey.endsWith(':open')).toBe(false);
    expect(courseReportKey.endsWith(':delivered')).toBe(false);

    expect(buildReminderReportKey('local-todo', 'todo', 't1', '2026-09-01:t1')).toBe(
      'local-todo:todo:t1:2026-09-01:t1',
    );
  });

  it('builds bounded SHA-256 idempotency keys that pass assertSafeId across canonical and max-length inputs', () => {
    const expectedCourseHash = createHash('sha256')
      .update('cs101|2026-09-01:2:1|v1', 'utf8')
      .digest('hex')
      .slice(0, 16);

    const courseQuiet = buildReminderIdempotencyKey('campus-course', 'course', 1, 'cs101', '2026-09-01:2:1', 'quiet');
    expect(courseQuiet).toBe(`env:campus-course:course:v1:${expectedCourseHash}:quiet`);
    expect(courseQuiet).toMatch(/^env:campus-course:course:v1:[0-9a-f]{16}:quiet$/);
    expect(courseQuiet).toHaveLength(50);
    expect(assertSafeId(courseQuiet, 'idempotencyKey')).toBe(courseQuiet);

    const courseOpen = buildReminderIdempotencyKey('campus-course', 'course', 1, 'cs101', '2026-09-01:2:1', 'open');
    expect(courseOpen).toMatch(/^env:campus-course:course:v1:[0-9a-f]{16}:open$/);
    expect(courseOpen).toHaveLength(49);
    expect(assertSafeId(courseOpen, 'idempotencyKey')).toBe(courseOpen);

    const todoOpen = buildReminderIdempotencyKey('local-todo', 'todo', 1, 't1', '2026-09-01:t1', 'open');
    expect(todoOpen).toMatch(/^env:local-todo:todo:v1:[0-9a-f]{16}:open$/);
    expect(todoOpen).toHaveLength(44);
    expect(assertSafeId(todoOpen, 'idempotencyKey')).toBe(todoOpen);

    // Distinct entityId, occurrenceKey, or version produce distinct digest segments.
    const bumpedVersion = buildReminderIdempotencyKey('campus-course', 'course', 2, 'cs101', '2026-09-01:2:1', 'open');
    expect(bumpedVersion).not.toBe(courseOpen);
    const otherOccurrence = buildReminderIdempotencyKey('campus-course', 'course', 1, 'cs101', '2026-09-08:2:1', 'open');
    expect(otherOccurrence).not.toBe(courseOpen);

    // Max-length 64-char entityId and 68-char composite todo occurrenceKey stay within 128 chars.
    const longEntityId = 'e'.repeat(64);
    const longOccurrenceKey = `2026-09-01:${'t'.repeat(57)}`;
    expect(longEntityId).toHaveLength(64);
    expect(longOccurrenceKey).toHaveLength(68);

    const phases: readonly ReminderPhase[] = ['quiet', 'open', 'delivered'];
    for (const phase of phases) {
      const longCourseKey = buildReminderIdempotencyKey('campus-course', 'course', 1, longEntityId, longOccurrenceKey, phase);
      expect(assertSafeId(longCourseKey, 'idempotencyKey')).toBe(longCourseKey);
      expect(longCourseKey.length).toBeLessThanOrEqual(128);

      const longTodoKey = buildReminderIdempotencyKey('local-todo', 'todo', 1, longEntityId, longOccurrenceKey, phase);
      expect(assertSafeId(longTodoKey, 'idempotencyKey')).toBe(longTodoKey);
      expect(longTodoKey.length).toBeLessThanOrEqual(128);
    }

    // Oversized adapterId + entityType still fail the whole-key assertSafeId gate.
    expect(() =>
      buildReminderIdempotencyKey('a'.repeat(64), 'b'.repeat(64), 1, 'cs101', '2026-09-01:2:1', 'delivered'),
    ).toThrow(/safe identifier/i);

    // Non-integer or negative version throws RangeError.
    expect(() => buildReminderIdempotencyKey('local-todo', 'todo', -1, 't1', '2026-09-01:t1', 'open')).toThrow(RangeError);
    expect(() => buildReminderIdempotencyKey('local-todo', 'todo', 1.5, 't1', '2026-09-01:t1', 'open')).toThrow(RangeError);
  });

  it('re-arms open windows on UTC day rollover and settles delivered or same-day windows', () => {
    const occ = '2026-09-01:2:1';
    expect(shouldRearmOpenWindow(`${occ}:open`, occ, '2026-09-02', '2026-09-01')).toBe(true);
    expect(shouldRearmOpenWindow(`${occ}:open`, occ, '2026-09-02', undefined)).toBe(true);

    expect(shouldRearmOpenWindow(`${occ}:open`, occ, '2026-09-01', '2026-09-01')).toBe(false);
    expect(shouldRearmOpenWindow(`${occ}:delivered`, occ, '2026-09-02', '2026-09-01')).toBe(false);
    expect(shouldRearmOpenWindow(`${occ}:quiet`, occ, '2026-09-02', '2026-09-01')).toBe(false);
    expect(shouldRearmOpenWindow(undefined, occ, '2026-09-02', '2026-09-01')).toBe(false);
    expect(shouldRearmOpenWindow('2026-09-02:2:1:open', occ, '2026-09-02', '2026-09-01')).toBe(false);
  });

  it('recognizes notified reminder outcomes across COMMIT/OBSERVATION_NOTIFIED and SILENT/DUPLICATE_REPORT', () => {
    const advanceShape: ReminderAdvance = {
      changed: true,
      windowKey: '2026-09-01:2:1:open',
      version: 2,
      occurrenceKey: '2026-09-01:2:1',
    };
    expect(advanceShape.changed).toBe(true);

    const notifiedCases: readonly ReminderAttemptOutcome[] = [
      { terminal: 'COMMIT', code: 'OBSERVATION_NOTIFIED' },
      { terminal: 'SILENT', code: 'DUPLICATE_REPORT' },
    ];
    for (const outcome of notifiedCases) {
      expect(isNotifiedOutcome(outcome)).toBe(true);
    }

    const nonNotifiedCases: readonly ReminderAttemptOutcome[] = [
      { terminal: 'SILENT', code: 'QUIET_HOURS' },
      { terminal: 'SILENT', code: 'INTERRUPTION_BUDGET_EXHAUSTED' },
      { terminal: 'BLOCKED', code: 'ENTITY_OWNER_MISMATCH' },
      { terminal: 'DEFERRED', code: 'DEFERRED_ACTION' },
      { terminal: 'HANDOVER', code: 'EXECUTION_FAILED' },
      { terminal: 'SILENT', code: 'OBSERVATION_NOTIFIED' },
      { terminal: 'COMMIT', code: 'DUPLICATE_REPORT' },
    ];
    for (const outcome of nonNotifiedCases) {
      expect(isNotifiedOutcome(outcome)).toBe(false);
    }
  });
});
