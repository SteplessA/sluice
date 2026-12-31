import {
  assertIsoTimestamp,
  assertSafeId,
  cloneDetached,
  deepFreeze,
  isPlainObject,
  type KernelEvent,
  type Principal,
} from './ir.js';
import { validatePrincipal } from './runtime.js';

/**
 * Detaches caller-owned event data at ingest entry into fresh, deep-frozen plain JSON.
 * Envelope fields are validated eagerly; payload-level issues stay reportable by handlers
 * as explicit BLOCKED run records.
 */
export function detachEvent(raw: KernelEvent): KernelEvent {
  if (!isPlainObject(raw)) {
    throw new TypeError('KernelEvent must be a plain object');
  }
  const kind = raw.kind;
  const eventId = assertSafeId(raw.eventId as string, 'eventId');
  const idempotencyKey = assertSafeId(raw.idempotencyKey as string, 'idempotencyKey');
  const occurredAt = assertIsoTimestamp(raw.occurredAt as string, 'occurredAt');
  if (typeof raw.source !== 'string' || raw.source.trim().length === 0) {
    throw new Error('event.source must be a non-empty string');
  }
  const principal: Principal = deepFreeze(validatePrincipal(raw.principal));
  const base = { eventId, idempotencyKey, occurredAt, source: raw.source, principal };
  if (kind !== 'action.request' && kind !== 'proposal.decision' && kind !== 'observation' && kind !== 'delegation.grant' && kind !== 'delegation.revoke') {
    return deepFreeze({ ...(cloneDetached(raw) as Record<string, unknown>), ...base }) as KernelEvent;
  }

  if (kind === 'delegation.grant') {
    if (typeof raw.toPrincipalId !== 'string') throw new Error('event.toPrincipalId must be a string');
    if (!Array.isArray(raw.scopes)) throw new Error('event.scopes must be an array');
    if (!Array.isArray(raw.actions)) throw new Error('event.actions must be an array');
    if (typeof raw.expiresAt !== 'string') throw new Error('event.expiresAt must be a string');
    if (raw.reason !== undefined && typeof raw.reason !== 'string') throw new Error('event.reason must be a string when provided');
    return deepFreeze({
      ...base,
      kind,
      toPrincipalId: raw.toPrincipalId,
      scopes: cloneDetached(raw.scopes),
      actions: cloneDetached(raw.actions),
      expiresAt: raw.expiresAt,
      ...(raw.reason !== undefined ? { reason: raw.reason } : {}),
    });
  }

  if (kind === 'delegation.revoke') {
    if (typeof raw.delegationId !== 'string') throw new Error('event.delegationId must be a string');
    if (raw.note !== undefined && typeof raw.note !== 'string') throw new Error('event.note must be a string when provided');
    return deepFreeze({
      ...base,
      kind,
      delegationId: raw.delegationId,
      ...(raw.note !== undefined ? { note: raw.note } : {}),
    });
  }

  if (kind === 'action.request') {
    const adapterId = assertSafeId(raw.adapterId as string, 'adapterId');
    const actionName = assertSafeId(raw.actionName as string, 'actionName');
    if (raw.reason !== undefined && typeof raw.reason !== 'string') throw new Error('event.reason must be a string when provided');
    if (raw.supersedePending !== undefined && typeof raw.supersedePending !== 'boolean') {
      throw new Error('event.supersedePending must be a boolean when provided');
    }
    const args = raw.args === undefined ? {} : cloneDetached(raw.args);
    return deepFreeze({
      ...base,
      kind,
      adapterId,
      actionName,
      args: args as Record<string, unknown>,
      ...(raw.reason !== undefined ? { reason: raw.reason } : {}),
      ...(raw.supersedePending !== undefined ? { supersedePending: raw.supersedePending } : {}),
    });
  }

  if (kind === 'proposal.decision') {
    const proposalId = assertSafeId(raw.proposalId as string, 'proposalId');
    if (typeof raw.decision !== 'string') throw new Error('event.decision must be a string');
    if (raw.expectedDigest !== undefined && typeof raw.expectedDigest !== 'string') {
      throw new Error('event.expectedDigest must be a string when provided');
    }
    if (raw.note !== undefined && typeof raw.note !== 'string') throw new Error('event.note must be a string when provided');
    return deepFreeze({
      ...base,
      kind,
      proposalId,
      decision: raw.decision as 'approve' | 'reject',
      ...(raw.expectedDigest !== undefined ? { expectedDigest: raw.expectedDigest } : {}),
      ...(raw.note !== undefined ? { note: raw.note } : {}),
    });
  }

  if (typeof raw.observedVersion !== 'number') throw new Error('event.observedVersion must be a number');
  if (typeof raw.ownerId !== 'string' || typeof raw.scope !== 'string') throw new Error('event.ownerId/scope must be strings');
  if (typeof raw.evidenceId !== 'string') throw new Error('event.evidenceId must be a string');
  if (raw.proactiveNotify !== undefined && typeof raw.proactiveNotify !== 'boolean') {
    throw new Error('event.proactiveNotify must be a boolean when provided');
  }
  if (raw.reportKey !== undefined && typeof raw.reportKey !== 'string') throw new Error('event.reportKey must be a string when provided');
  if (raw.onBehalfOf !== undefined && (typeof raw.onBehalfOf !== 'string' || raw.onBehalfOf.trim().length === 0)) {
    throw new Error('event.onBehalfOf must be a non-empty string when provided');
  }
  return deepFreeze({
    ...base,
    kind,
    ref: cloneDetached(raw.ref),
    observedVersion: raw.observedVersion,
    ownerId: raw.ownerId,
    scope: raw.scope,
    data: raw.data === undefined ? {} : cloneDetached(raw.data),
    evidenceId: raw.evidenceId,
    ...(raw.onBehalfOf !== undefined ? { onBehalfOf: raw.onBehalfOf } : {}),
    ...(raw.proactiveNotify !== undefined ? { proactiveNotify: raw.proactiveNotify } : {}),
    ...(raw.reportKey !== undefined ? { reportKey: raw.reportKey } : {}),
  });
}
