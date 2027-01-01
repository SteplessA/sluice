import {
  assertIsoTimestamp,
  assertSafeId,
  assertValidScope,
  assertValidScopeGrant,
  cloneFrozen,
  isPlainObject,
  type ActionManifest,
  type Delegation,
  type DelegationGrantEvent,
  type DelegationRevokeEvent,
  type KernelEvent,
  type Principal,
} from './ir.js';
import {
  delegationCoversScope,
  result,
  scopeGrantCovers,
  type KernelRuntime,
  type PartialRecord,
} from './runtime.js';
import type { KernelSnapshot } from './store.js';

/** Delegation action token that authorises recording observations for the delegating owner. */
export const OBSERVATION_ACTION = 'observation';
/** Delegation action token that authorises proactive notifications on behalf of the delegating owner. */
export const OBSERVATION_NOTIFY_ACTION = 'observation.notify';

const MAX_DELEGATED_GRANTS = 64;

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** True when every scope covered by the delegated grant is also covered by the owner grant. */
function grantSubsumes(ownerGrant: string, delegatedGrant: string): boolean {
  if (ownerGrant === '*') return true;
  if (delegatedGrant === '*') return false;
  if (!delegatedGrant.endsWith(':*')) return scopeGrantCovers(ownerGrant, delegatedGrant);
  // A namespace wildcard spans every scope below its namespace, so only an owner wildcard at the same or a broader namespace bounds it.
  if (!ownerGrant.endsWith(':*')) return false;
  return scopeGrantCovers(ownerGrant, delegatedGrant.slice(0, -2));
}

/**
 * Chooses a concrete run scope from delegation grants so records stay visible to their
 * participants: an exact scope is used directly, a namespace wildcard maps to a concrete
 * scope inside that namespace, and a root wildcard or malformed list uses the neutral
 * 'global' scope.
 */
export function delegationRunScope(grants: unknown): string {
  if (!Array.isArray(grants)) return 'global';
  for (const grant of grants) {
    if (typeof grant !== 'string') continue;
    if (grant === '*') return 'global';
    if (grant.endsWith(':*')) {
      const candidate = `${grant.slice(0, -2)}:delegation`;
      try {
        return assertValidScope(candidate, 'delegation.scope');
      } catch {
        continue;
      }
    }
    try {
      return assertValidScope(grant, 'delegation.scope');
    } catch {
      // Malformed grants fall through to the neutral run scope.
    }
  }
  return 'global';
}

/** A delegation is active at a point in time inside its validity window before any revocation. */
export function isDelegationActive(delegation: Delegation, at: string): boolean {
  return (
    delegation.issuedAt <= at &&
    at < delegation.expiresAt &&
    (delegation.revokedAt === null || at < delegation.revokedAt)
  );
}

export function findDelegation(
  delegations: readonly Delegation[],
  fromOwnerId: string,
  toPrincipalId: string,
  scope: string,
  action: string,
  at: string,
): Delegation | null {
  return (
    delegations.find(
      (delegation) =>
        delegation.fromOwnerId === fromOwnerId &&
        delegation.toPrincipalId === toPrincipalId &&
        isDelegationActive(delegation, at) &&
        delegation.actions.includes(action) &&
        delegationCoversScope(delegation.scopes, scope),
    ) ?? null
  );
}

/** Resolves the active delegation that lets an agent perform a manifest action on an owner's entity. */
export function findActionDelegation(
  draft: KernelSnapshot,
  actor: Principal,
  ownerId: string,
  manifest: ActionManifest,
  at: string,
): Delegation | null {
  const action = `${manifest.adapterId}.${manifest.actionName}`;
  return findDelegation(draft.delegations, ownerId, actor.id, manifest.defaultScope, action, at);
}

/** Resolves the active delegation that lets a sensor report observations for an owner. */
export function findObservationDelegation(
  delegations: readonly Delegation[],
  ownerId: string,
  actorId: string,
  scope: string,
  notify: boolean,
  at: string,
): Delegation | null {
  const actions = notify ? [OBSERVATION_NOTIFY_ACTION] : [OBSERVATION_ACTION, OBSERVATION_NOTIFY_ACTION];
  for (const action of actions) {
    const found = findDelegation(delegations, ownerId, actorId, scope, action, at);
    if (found) return found;
  }
  return null;
}

/** Validates one persisted delegation row; snapshot validation wraps failures as StorageCorruptionError. */
export function checkDelegationRow(raw: unknown, label: string): void {
  if (!isPlainObject(raw)) throw new Error(`${label} must be an object`);
  assertSafeId(raw.delegationId as string, `${label}.delegationId`);
  assertSafeId(raw.fromOwnerId as string, `${label}.fromOwnerId`);
  assertSafeId(raw.toPrincipalId as string, `${label}.toPrincipalId`);
  if (raw.fromOwnerId === raw.toPrincipalId) throw new Error(`${label} names two distinct principals`);
  if (!Array.isArray(raw.scopes) || raw.scopes.length === 0) throw new Error(`${label}.scopes must be a non-empty array`);
  raw.scopes.forEach((scope: unknown, i: number) => assertValidScopeGrant(scope as string, `${label}.scopes[${i}]`));
  if (!Array.isArray(raw.actions) || raw.actions.length === 0) throw new Error(`${label}.actions must be a non-empty array`);
  raw.actions.forEach((action: unknown, i: number) => assertSafeId(action as string, `${label}.actions[${i}]`));
  const issuedAt = assertIsoTimestamp(raw.issuedAt as string, `${label}.issuedAt`);
  const expiresAt = assertIsoTimestamp(raw.expiresAt as string, `${label}.expiresAt`);
  if (Date.parse(expiresAt) <= Date.parse(issuedAt)) throw new Error(`${label}.expiresAt must be after issuedAt`);
  if (raw.revokedAt !== null) assertIsoTimestamp(raw.revokedAt as string, `${label}.revokedAt`);
  if (typeof raw.reason !== 'string') throw new Error(`${label}.reason must be a string`);
}

export function handleDelegationGrant(
  runtime: KernelRuntime,
  draft: KernelSnapshot,
  event: DelegationGrantEvent,
): PartialRecord {
  const scope = delegationRunScope(event.scopes);
  const principal = event.principal;
  if (principal.role !== 'owner') {
    return result(scope, 'BLOCKED', 'ROLE_DENIED', 'Only an owner grants delegations');
  }
  let toPrincipalId: string;
  try {
    toPrincipalId = assertSafeId(event.toPrincipalId, 'delegation.toPrincipalId');
  } catch (err) {
    return result(scope, 'BLOCKED', 'INVALID_DELEGATION', `Delegation recipient is malformed: ${errorMessage(err)}`);
  }
  if (toPrincipalId === principal.id) {
    return result(scope, 'BLOCKED', 'INVALID_DELEGATION', 'A delegation names a different principal');
  }
  let scopes: string[];
  let actions: string[];
  let expiresAt: string;
  try {
    if (!Array.isArray(event.scopes) || event.scopes.length === 0 || event.scopes.length > MAX_DELEGATED_GRANTS) {
      throw new Error(`scopes must list 1..${MAX_DELEGATED_GRANTS} scope grants`);
    }
    scopes = event.scopes.map((s) => assertValidScopeGrant(s, 'delegation.scope'));
    if (scopes.some((s) => !principal.scopes.some((grant) => grantSubsumes(grant, s)))) {
      return result(scope, 'BLOCKED', 'SCOPE_DENIED', 'Delegated scopes stay within the owner scope grants');
    }
    if (!Array.isArray(event.actions) || event.actions.length === 0 || event.actions.length > MAX_DELEGATED_GRANTS) {
      throw new Error(`actions must list 1..${MAX_DELEGATED_GRANTS} action names`);
    }
    actions = event.actions.map((a) => assertSafeId(a, 'delegation.actions'));
    expiresAt = assertIsoTimestamp(event.expiresAt, 'delegation.expiresAt');
  } catch (err) {
    return result(scope, 'BLOCKED', 'INVALID_DELEGATION', `Delegation is malformed: ${errorMessage(err)}`);
  }
  if (Date.parse(expiresAt) <= Date.parse(runtime.now)) {
    return result(scope, 'BLOCKED', 'INVALID_DELEGATION', 'Delegation expiresAt must be in the future');
  }
  if (event.reason !== undefined && (typeof event.reason !== 'string' || event.reason.trim().length === 0)) {
    return result(scope, 'BLOCKED', 'INVALID_DELEGATION', 'Delegation reason must be a non-empty string when provided');
  }
  const delegation: Delegation = cloneFrozen({
    delegationId: runtime.newId('dlg'),
    fromOwnerId: principal.id,
    toPrincipalId,
    scopes,
    actions,
    issuedAt: runtime.now,
    expiresAt,
    revokedAt: null,
    reason: event.reason ?? 'Owner delegation',
  });
  draft.delegations.push(delegation);
  return result(scope, 'COMMIT', 'DELEGATION_GRANTED', `Delegated ${actions.join(', ')} to ${toPrincipalId} until ${expiresAt}`, {
    delegationId: delegation.delegationId,
  });
}

export function handleDelegationRevoke(
  runtime: KernelRuntime,
  draft: KernelSnapshot,
  event: DelegationRevokeEvent,
): PartialRecord {
  const found = draft.delegations.find((delegation) => delegation.delegationId === event.delegationId);
  if (!found) {
    return result('global', 'BLOCKED', 'DELEGATION_NOT_FOUND', `Delegation not found: ${event.delegationId}`);
  }
  const scope = delegationRunScope(found.scopes);
  if (event.principal.role !== 'owner' || event.principal.id !== found.fromOwnerId) {
    return result(scope, 'BLOCKED', 'APPROVAL_UNAUTHORIZED', 'The granting owner revokes a delegation', {
      delegationId: found.delegationId,
    });
  }
  if (found.revokedAt !== null) {
    return result(scope, 'SILENT', 'DELEGATION_ALREADY_REVOKED', `Delegation ${found.delegationId} was already revoked`, {
      delegationId: found.delegationId,
    });
  }
  const index = draft.delegations.indexOf(found);
  draft.delegations[index] = cloneFrozen({ ...found, revokedAt: runtime.now });
  return result(scope, 'COMMIT', 'DELEGATION_REVOKED', `Delegation ${found.delegationId} revoked`, {
    delegationId: found.delegationId,
  });
}

/** Re-exported so decision and action handlers share one delegation lookup shape. */
export type DelegationEvent = Extract<KernelEvent, { kind: 'delegation.grant' | 'delegation.revoke' }>;
