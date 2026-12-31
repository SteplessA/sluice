import { createHash } from 'node:crypto';
import { assertSafeId } from '../index.js';

export type ReminderPhase = 'quiet' | 'open' | 'delivered';

export interface ReminderAdvance {
  readonly changed: boolean;
  readonly windowKey: string | null;
  readonly version: number;
  readonly occurrenceKey: string | null;
}

export interface ReminderAttemptOutcome {
  readonly terminal: 'SILENT' | 'COMMIT' | 'DEFERRED' | 'HANDOVER' | 'BLOCKED';
  readonly code: string;
}

const REMINDER_PHASES: ReadonlySet<ReminderPhase> = new Set<ReminderPhase>(['quiet', 'open', 'delivered']);

function isReminderPhase(value: string): value is ReminderPhase {
  return REMINDER_PHASES.has(value as ReminderPhase);
}

/** Formats an occurrence key and reminder phase as `<occurrenceKey>:<phase>`. */
export function formatWindowKey(occurrenceKey: string, phase: ReminderPhase): string {
  return `${occurrenceKey}:${phase}`;
}

/** Extracts the phase from a window key when its prefix matches `occurrenceKey`. */
export function parseWindowPhase(windowKey: string | undefined, occurrenceKey: string): ReminderPhase | null {
  if (!windowKey || occurrenceKey.length === 0) return null;
  const prefix = `${occurrenceKey}:`;
  if (!windowKey.startsWith(prefix)) return null;
  const phase = windowKey.slice(prefix.length);
  return isReminderPhase(phase) ? phase : null;
}

/** Builds an occurrence-stable report key without a phase suffix. */
export function buildReminderReportKey(
  adapterId: string,
  entityType: string,
  entityId: string,
  occurrenceKey: string,
): string {
  return `${adapterId}:${entityType}:${entityId}:${occurrenceKey}`;
}

/**
 * Builds a bounded per-attempt idempotency key using a 16-hex SHA-256 digest
 * over `entityId|occurrenceKey|v<version>` and validates the whole key via `assertSafeId`.
 */
export function buildReminderIdempotencyKey(
  adapterId: string,
  entityType: string,
  version: number,
  entityId: string,
  occurrenceKey: string,
  phase: ReminderPhase,
): string {
  if (!Number.isInteger(version) || version < 0) {
    throw new RangeError(`Expected non-negative integer version, received ${String(version)}`);
  }
  if (!isReminderPhase(phase)) {
    throw new RangeError(`Unknown reminder phase: "${String(phase)}"`);
  }
  const digest = createHash('sha256')
    .update(`${entityId}|${occurrenceKey}|v${version}`, 'utf8')
    .digest('hex')
    .slice(0, 16);
  return assertSafeId(`env:${adapterId}:${entityType}:v${version}:${digest}:${phase}`, 'idempotencyKey');
}

/** Returns true when an occurrence sits in `:open` and may re-arm on a new UTC day. */
export function shouldRearmOpenWindow(
  currentWindowKey: string | undefined,
  occurrenceKey: string,
  nowUtcDay: string,
  lastAttemptDay: string | undefined,
): boolean {
  return (
    parseWindowPhase(currentWindowKey, occurrenceKey) === 'open' &&
    nowUtcDay.length > 0 &&
    lastAttemptDay !== nowUtcDay
  );
}

/** Returns true for outcomes that mark a reminder occurrence as delivered. */
export function isNotifiedOutcome(outcome: ReminderAttemptOutcome): boolean {
  return (
    (outcome.terminal === 'COMMIT' && outcome.code === 'OBSERVATION_NOTIFIED') ||
    (outcome.terminal === 'SILENT' && outcome.code === 'DUPLICATE_REPORT')
  );
}
