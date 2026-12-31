import {
  PROPOSAL_STATUSES,
  PRINCIPAL_ROLES,
  TERMINALS,
  assertIsoTimestamp,
  assertSafeId,
  assertValidScope,
  assertValidScopeGrant,
  isPlainObject,
  validateEntityRef,
  validateEntitySnapshot,
  type ActionPermit,
  type VerificationResult,
} from './ir.js';
import { isValidDayKey, type PrincipalLedger } from './ledger.js';

const HEX64 = /^[0-9a-f]{64}$/;

/** Throws a plain Error; validateSnapshot wraps every failure as StorageCorruptionError. */
export function fail(message: string): never {
  throw new Error(message);
}

export function isNonNegInt(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0;
}

export function isOptionalNonNegInt(value: unknown): value is number | null {
  return value === null || isNonNegInt(value);
}

export function isOptionalString(value: unknown): value is string | null {
  return value === null || typeof value === 'string';
}

export function checkTimestamp(value: unknown, label: string): void {
  if (typeof value !== 'string') fail(`${label} must be a timestamp`);
  try {
    assertIsoTimestamp(value, label);
  } catch (err) {
    fail(`${label}: ${err instanceof Error ? err.message : String(err)}`);
  }
}

export function checkSafeId(value: unknown, label: string): void {
  if (typeof value !== 'string') fail(`${label} must be a string identifier`);
  try {
    assertSafeId(value, label);
  } catch (err) {
    fail(`${label}: ${err instanceof Error ? err.message : String(err)}`);
  }
}

export function checkScope(value: unknown, label: string): void {
  if (typeof value !== 'string') fail(`${label} must be a scope string`);
  try {
    assertValidScope(value, label);
  } catch (err) {
    fail(`${label}: ${err instanceof Error ? err.message : String(err)}`);
  }
}

function checkRef(value: unknown, label: string): void {
  try {
    validateEntityRef(value, label);
  } catch (err) {
    fail(`${label}: ${err instanceof Error ? err.message : String(err)}`);
  }
}

export function checkSnapshot(value: unknown, label: string): void {
  try {
    validateEntitySnapshot(value, label);
  } catch (err) {
    fail(`${label}: ${err instanceof Error ? err.message : String(err)}`);
  }
}

/** Terminal proposals carry only audit metadata; their argument payload is redacted on resolution. */
export function isTerminalProposalStatus(status: unknown): boolean {
  return typeof status === 'string' && PROPOSAL_STATUSES.includes(status as never) && status !== 'pending' && status !== 'executing';
}

export function checkProposal(raw: unknown, idx: number): void {
  const label = `proposal[${idx}]`;
  if (!isPlainObject(raw)) fail(`${label} must be an object`);
  checkSafeId(raw.id, `${label}.id`);
  checkSafeId(raw.principalId, `${label}.principalId`);
  if (typeof raw.requesterRole !== 'string' || !PRINCIPAL_ROLES.includes(raw.requesterRole as never)) {
    fail(`${label}.requesterRole is unsupported`);
  }
  if (!Array.isArray(raw.requesterScopes) || raw.requesterScopes.length === 0) fail(`${label}.requesterScopes must be a non-empty array`);
  raw.requesterScopes.forEach((s: unknown, i: number) => {
    if (typeof s !== 'string') fail(`${label}.requesterScopes[${i}] must be a string`);
    try {
      assertValidScopeGrant(s, `${label}.requesterScopes[${i}]`);
    } catch (err) {
      fail(`${label}.requesterScopes[${i}]: ${err instanceof Error ? err.message : String(err)}`);
    }
  });
  checkScope(raw.scope, `${label}.scope`);
  checkSafeId(raw.adapterId, `${label}.adapterId`);
  checkSafeId(raw.actionName, `${label}.actionName`);
  checkSafeId(raw.manifestVersion, `${label}.manifestVersion`);
  if (!isPlainObject(raw.args)) fail(`${label}.args must be a plain object`);
  if (typeof raw.proposalDigest !== 'string' || !HEX64.test(raw.proposalDigest)) fail(`${label}.proposalDigest is malformed`);
  if (raw.targetRef !== null) checkRef(raw.targetRef, `${label}.targetRef`);
  if (!isOptionalNonNegInt(raw.expectedEntityVersion)) fail(`${label}.expectedEntityVersion is invalid`);
  if (raw.beforeSnapshot !== null) checkSnapshot(raw.beforeSnapshot, `${label}.beforeSnapshot`);
  if (!isNonNegInt(raw.epoch)) fail(`${label}.epoch is invalid`);
  if (typeof raw.reason !== 'string') fail(`${label}.reason must be a string`);
  if (typeof raw.status !== 'string' || !PROPOSAL_STATUSES.includes(raw.status as never)) fail(`${label}.status is invalid`);
  if (typeof raw.redacted !== 'boolean') fail(`${label}.redacted must be a boolean`);
  if (isTerminalProposalStatus(raw.status)) {
    if (!raw.redacted) fail(`${label} resolved proposals are redacted`);
    if (Object.keys(raw.args).length !== 0) fail(`${label}.args must be empty once redacted`);
    if (raw.beforeSnapshot !== null) fail(`${label}.beforeSnapshot must be null once redacted`);
  } else if (raw.redacted) {
    fail(`${label} open proposals keep their confirmation payload`);
  }
  checkTimestamp(raw.createdAt, `${label}.createdAt`);
  checkTimestamp(raw.expiresAt, `${label}.expiresAt`);
  if (raw.resolvedAt !== null) checkTimestamp(raw.resolvedAt, `${label}.resolvedAt`);
  if (raw.resolvedBy !== null) checkSafeId(raw.resolvedBy, `${label}.resolvedBy`);
  if (!isOptionalString(raw.resolutionNote)) fail(`${label}.resolutionNote is invalid`);
}

export function checkPermit(raw: unknown, idx: number): void {
  const label = `permit[${idx}]`;
  if (!isPlainObject(raw)) fail(`${label} must be an object`);
  checkSafeId(raw.permitId, `${label}.permitId`);
  if (raw.proposalId !== null) checkSafeId(raw.proposalId, `${label}.proposalId`);
  checkSafeId(raw.principalId, `${label}.principalId`);
  checkScope(raw.scope, `${label}.scope`);
  checkSafeId(raw.adapterId, `${label}.adapterId`);
  checkSafeId(raw.actionName, `${label}.actionName`);
  checkSafeId(raw.manifestVersion, `${label}.manifestVersion`);
  if (typeof raw.proposalDigest !== 'string' || !HEX64.test(raw.proposalDigest)) fail(`${label}.proposalDigest is malformed`);
  if (!isNonNegInt(raw.epoch)) fail(`${label}.epoch is invalid`);
  checkTimestamp(raw.issuedAt, `${label}.issuedAt`);
  checkTimestamp(raw.expiresAt, `${label}.expiresAt`);
  if (raw.consumedAt !== null) checkTimestamp(raw.consumedAt, `${label}.consumedAt`);
}

function checkVerification(raw: unknown, label: string): void {
  if (raw === null) return;
  if (!isPlainObject(raw)) fail(`${label} must be an object or null`);
  const v = raw as Partial<VerificationResult>;
  if (typeof v.checked !== 'boolean' || typeof v.ok !== 'boolean' || !isOptionalNonNegInt(v.afterVersion) || typeof v.note !== 'string') {
    fail(`${label} is malformed`);
  }
}

export function checkRun(raw: unknown, idx: number): void {
  const label = `run[${idx}]`;
  if (!isPlainObject(raw)) fail(`${label} must be an object`);
  if (!isNonNegInt(raw.seq)) fail(`${label}.seq is invalid`);
  checkSafeId(raw.runId, `${label}.runId`);
  checkSafeId(raw.eventId, `${label}.eventId`);
  checkSafeId(raw.idempotencyKey, `${label}.idempotencyKey`);
  checkTimestamp(raw.occurredAt, `${label}.occurredAt`);
  if (typeof raw.source !== 'string') fail(`${label}.source must be a string`);
  checkSafeId(raw.principalId, `${label}.principalId`);
  checkScope(raw.scope, `${label}.scope`);
  if (typeof raw.terminal !== 'string' || !TERMINALS.includes(raw.terminal as never)) fail(`${label}.terminal is invalid`);
  if (typeof raw.code !== 'string' || typeof raw.summary !== 'string') fail(`${label}.code/summary must be strings`);
  if (raw.proposalId !== null) checkSafeId(raw.proposalId, `${label}.proposalId`);
  if (raw.permitId !== null) checkSafeId(raw.permitId, `${label}.permitId`);
  if (raw.delegationId !== null) checkSafeId(raw.delegationId, `${label}.delegationId`);
  if (raw.entityRef !== null) checkRef(raw.entityRef, `${label}.entityRef`);
  if (!isOptionalNonNegInt(raw.beforeVersion) || !isOptionalNonNegInt(raw.afterVersion)) fail(`${label}.versions are invalid`);
  checkVerification(raw.verification, `${label}.verification`);
  if (!Array.isArray(raw.evidenceIds) || !raw.evidenceIds.every((id) => typeof id === 'string')) {
    fail(`${label}.evidenceIds must be a string array`);
  }
  if (raw.prevHash !== null && (typeof raw.prevHash !== 'string' || !HEX64.test(raw.prevHash))) {
    fail(`${label}.prevHash is malformed`);
  }
  if (typeof raw.recordHash !== 'string' || !HEX64.test(raw.recordHash)) fail(`${label}.recordHash is malformed`);
}

export function checkLedger(raw: unknown): void {
  if (!isPlainObject(raw)) fail('ledger must be an object');
  if (typeof raw.dayKey !== 'string' || !isValidDayKey(raw.dayKey)) fail('ledger.dayKey is invalid');
  if (!isPlainObject(raw.byPrincipal)) fail('ledger.byPrincipal must be an object');
  for (const [pid, value] of Object.entries(raw.byPrincipal)) {
    checkSafeId(pid, 'ledger principal key');
    if (!isPlainObject(value)) fail(`ledger entry for ${pid} must be an object`);
    const p = value as Partial<PrincipalLedger>;
    if (!isNonNegInt(p.actionsCharged) || !isNonNegInt(p.proactiveNotificationsCharged)) {
      fail(`ledger counters for ${pid} are invalid`);
    }
    if (!Array.isArray(p.deliveredReportKeys) || !p.deliveredReportKeys.every((k) => typeof k === 'string')) {
      fail(`ledger report keys for ${pid} are invalid`);
    }
  }
}

export { HEX64 };
export type { ActionPermit };
