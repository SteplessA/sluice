import { assertIsoTimestamp, assertSafeId, cloneFrozen, isPlainObject } from './ir.js';

export interface QuietHours {
  readonly startHour: number; // 0..23 inclusive
  readonly endHour: number; // 0..23 exclusive; wraps midnight when startHour > endHour (e.g. 22..8)
  readonly utcOffsetMinutes?: number; // local wall-clock offset from UTC in minutes (-720..840), default 0
}

export interface LedgerPolicy {
  readonly maxActionsPerDay: number;
  readonly maxProactiveNotificationsPerDay: number;
  readonly quietHours: QuietHours | null;
  readonly defaultProposalTtlMs: number;
  /** Retained run records per snapshot; older runs leave through the archive seam. */
  readonly maxRetainedRuns: number;
  /** Retained idempotency records per snapshot; ages independently of the run window. */
  readonly maxRetainedIdempotencyKeys: number;
}

export interface PrincipalLedger {
  actionsCharged: number;
  proactiveNotificationsCharged: number;
  deliveredReportKeys: string[];
}

export interface LedgerCounters {
  dayKey: string;
  byPrincipal: Record<string, PrincipalLedger>;
}

function principalCounters(counters: LedgerCounters, pid: string): PrincipalLedger {
  return Object.hasOwn(counters.byPrincipal, pid) ? counters.byPrincipal[pid]! : emptyPrincipalLedger();
}

export const DEFAULT_LEDGER_POLICY: LedgerPolicy = cloneFrozen({
  maxActionsPerDay: 200,
  maxProactiveNotificationsPerDay: 10,
  quietHours: { startHour: 22, endHour: 8, utcOffsetMinutes: 0 },
  defaultProposalTtlMs: 15 * 60 * 1000,
  maxRetainedRuns: 10_000,
  maxRetainedIdempotencyKeys: 10_000,
});

const MAX_RETENTION_WINDOW = 100_000;

const MAX_REPORT_KEYS = 500;
const DAY_KEY_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

export function validateLedgerPolicy(policy: LedgerPolicy): LedgerPolicy {
  if (!Number.isInteger(policy.maxActionsPerDay) || policy.maxActionsPerDay < 0) {
    throw new RangeError('LedgerPolicy.maxActionsPerDay must be a non-negative integer');
  }
  if (!Number.isInteger(policy.maxProactiveNotificationsPerDay) || policy.maxProactiveNotificationsPerDay < 0) {
    throw new RangeError('LedgerPolicy.maxProactiveNotificationsPerDay must be a non-negative integer');
  }
  if (typeof policy.defaultProposalTtlMs !== 'number' || !Number.isFinite(policy.defaultProposalTtlMs) || policy.defaultProposalTtlMs <= 0) {
    throw new RangeError('LedgerPolicy.defaultProposalTtlMs must be a positive finite number');
  }
  if (!Number.isInteger(policy.maxRetainedRuns) || policy.maxRetainedRuns < 1 || policy.maxRetainedRuns > MAX_RETENTION_WINDOW) {
    throw new RangeError(`LedgerPolicy.maxRetainedRuns must be an integer in 1..${MAX_RETENTION_WINDOW}`);
  }
  if (
    !Number.isInteger(policy.maxRetainedIdempotencyKeys) ||
    policy.maxRetainedIdempotencyKeys < 1 ||
    policy.maxRetainedIdempotencyKeys > MAX_RETENTION_WINDOW
  ) {
    throw new RangeError(`LedgerPolicy.maxRetainedIdempotencyKeys must be an integer in 1..${MAX_RETENTION_WINDOW}`);
  }
  if (policy.quietHours !== null) {
    if (!isPlainObject(policy.quietHours)) {
      throw new RangeError('LedgerPolicy.quietHours must be null or a { startHour, endHour } object');
    }
    const { startHour, endHour, utcOffsetMinutes = 0 } = policy.quietHours;
    if (
      !Number.isInteger(startHour) ||
      !Number.isInteger(endHour) ||
      startHour < 0 ||
      startHour > 23 ||
      endHour < 0 ||
      endHour > 23 ||
      startHour === endHour
    ) {
      throw new RangeError('QuietHours requires distinct integer hours in 0..23');
    }
    if (!Number.isInteger(utcOffsetMinutes) || utcOffsetMinutes < -720 || utcOffsetMinutes > 840) {
      throw new RangeError('QuietHours.utcOffsetMinutes must be an integer in -720..840');
    }
  }
  return cloneFrozen(policy);
}

/** Merges caller-supplied policy overrides over the default ledger policy and validates the result. */
export function buildLedgerPolicy(partial: Partial<LedgerPolicy> | undefined): LedgerPolicy {
  if (partial === undefined) return DEFAULT_LEDGER_POLICY;
  const quietHours =
    partial.quietHours === undefined
      ? DEFAULT_LEDGER_POLICY.quietHours
      : partial.quietHours === null
        ? null
        : { ...partial.quietHours };
  const merged: LedgerPolicy = {
    maxActionsPerDay: partial.maxActionsPerDay ?? DEFAULT_LEDGER_POLICY.maxActionsPerDay,
    maxProactiveNotificationsPerDay: partial.maxProactiveNotificationsPerDay ?? DEFAULT_LEDGER_POLICY.maxProactiveNotificationsPerDay,
    quietHours,
    defaultProposalTtlMs: partial.defaultProposalTtlMs ?? DEFAULT_LEDGER_POLICY.defaultProposalTtlMs,
    maxRetainedRuns: partial.maxRetainedRuns ?? DEFAULT_LEDGER_POLICY.maxRetainedRuns,
    maxRetainedIdempotencyKeys: partial.maxRetainedIdempotencyKeys ?? DEFAULT_LEDGER_POLICY.maxRetainedIdempotencyKeys,
  };
  return validateLedgerPolicy(merged);
}

export function utcDayKey(nowIso: string): string {
  assertIsoTimestamp(nowIso, 'now');
  return nowIso.slice(0, 10);
}

export function isValidDayKey(value: string): boolean {
  if (!DAY_KEY_PATTERN.test(value)) return false;
  const parsed = Date.parse(`${value}T00:00:00.000Z`);
  return Number.isFinite(parsed) && new Date(parsed).toISOString().slice(0, 10) === value;
}

function emptyPrincipalLedger(): PrincipalLedger {
  return {
    actionsCharged: 0,
    proactiveNotificationsCharged: 0,
    deliveredReportKeys: [],
  };
}

/** Rolls daily counters forward monotonically; past timestamps keep current day counters intact. */
export function normalizeCounters(counters: LedgerCounters, nowIso: string): LedgerCounters {
  const day = utcDayKey(nowIso);
  if (day > counters.dayKey) {
    return {
      dayKey: day,
      byPrincipal: {},
    };
  }
  return counters;
}

export function isWithinQuietHours(nowIso: string, quiet: QuietHours | null): boolean {
  if (!quiet) return false;
  const utcMillis = Date.parse(assertIsoTimestamp(nowIso, 'now'));
  const offsetMs = (quiet.utcOffsetMinutes ?? 0) * 60_000;
  const localMillis = utcMillis + offsetMs;
  const localHour = Math.floor((((localMillis % 86_400_000) + 86_400_000) % 86_400_000) / 3_600_000);
  const { startHour, endHour } = quiet;
  if (startHour < endHour) {
    return localHour >= startHour && localHour < endHour;
  }
  return localHour >= startHour || localHour < endHour;
}

export function reserveActionBudget(
  counters: LedgerCounters,
  policy: LedgerPolicy,
  principalId: string,
  nowIso: string,
): { ok: true; next: LedgerCounters } | { ok: false; code: string; reason: string } {
  const pid = assertSafeId(principalId, 'principalId');
  const normalized = normalizeCounters(counters, nowIso);
  const current = principalCounters(normalized, pid);
  if (current.actionsCharged >= policy.maxActionsPerDay) {
    return {
      ok: false,
      code: 'ACTION_BUDGET_EXHAUSTED',
      reason: `Daily action limit reached (${policy.maxActionsPerDay})`,
    };
  }
  return {
    ok: true,
    next: {
      dayKey: normalized.dayKey,
      byPrincipal: {
        ...normalized.byPrincipal,
        [pid]: {
          ...current,
          actionsCharged: current.actionsCharged + 1,
        },
      },
    },
  };
}

export function checkProactiveInterruption(
  counters: LedgerCounters,
  policy: LedgerPolicy,
  principalId: string,
  reportKey: string | undefined,
  nowIso: string,
): { allow: true; next: LedgerCounters } | { allow: false; code: string; reason: string } {
  const pid = assertSafeId(principalId, 'principalId');
  const normalized = normalizeCounters(counters, nowIso);
  const current = principalCounters(normalized, pid);

  if (isWithinQuietHours(nowIso, policy.quietHours)) {
    return {
      allow: false,
      code: 'QUIET_HOURS',
      reason: 'Proactive notification deferred during quiet hours',
    };
  }
  if (reportKey && current.deliveredReportKeys.includes(reportKey)) {
    return {
      allow: false,
      code: 'DUPLICATE_REPORT',
      reason: `Report already delivered today: ${reportKey}`,
    };
  }
  if (current.proactiveNotificationsCharged >= policy.maxProactiveNotificationsPerDay) {
    return {
      allow: false,
      code: 'INTERRUPTION_BUDGET_EXHAUSTED',
      reason: `Daily proactive notification limit reached (${policy.maxProactiveNotificationsPerDay})`,
    };
  }
  const nextKeys = reportKey
    ? [...current.deliveredReportKeys, reportKey].slice(-MAX_REPORT_KEYS)
    : current.deliveredReportKeys;
  return {
    allow: true,
    next: {
      dayKey: normalized.dayKey,
      byPrincipal: {
        ...normalized.byPrincipal,
        [pid]: {
          ...current,
          proactiveNotificationsCharged: current.proactiveNotificationsCharged + 1,
          deliveredReportKeys: nextKeys,
        },
      },
    },
  };
}
