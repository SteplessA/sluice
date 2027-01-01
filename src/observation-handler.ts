import {
  assertSafeId,
  assertValidScope,
  cloneFrozen,
  entityMapKey,
  isPlainObject,
  sha256Canonical,
  validateEntityRef,
  type KernelEvent,
  type RunRecord,
} from './ir.js';
import { checkProactiveInterruption } from './ledger.js';
import { findObservationDelegation } from './delegation.js';
import { canAccessScope, result, type KernelRuntime, type PartialRecord } from './runtime.js';
import type { KernelSnapshot } from './store.js';

const OBSERVATION_ROLES = new Set(['owner', 'collaborator', 'system']);

type ObservationResultFields = Partial<
  Pick<RunRecord, 'delegationId' | 'entityRef' | 'beforeVersion' | 'afterVersion' | 'evidenceIds'>
>;

/** Applies the interruption gate for a proactive observation and charges the ledger when it allows delivery. */
function proactiveDecision(
  runtime: KernelRuntime,
  draft: KernelSnapshot,
  scope: string,
  ownerId: string,
  reportKey: string | undefined,
  fields: ObservationResultFields,
): PartialRecord {
  const gate = checkProactiveInterruption(draft.ledger, runtime.policy, ownerId, reportKey, runtime.now);
  if (!gate.allow) {
    const terminal = gate.code === 'DUPLICATE_REPORT' || gate.code === 'QUIET_HOURS' || gate.code === 'INTERRUPTION_BUDGET_EXHAUSTED' ? 'SILENT' : 'HANDOVER';
    return result(scope, terminal, gate.code, gate.reason, fields);
  }
  draft.ledger = gate.next;
  return result(scope, 'COMMIT', 'OBSERVATION_NOTIFIED', 'Observation recorded and notification window open', fields);
}

export function handleObservation(
  runtime: KernelRuntime,
  draft: KernelSnapshot,
  event: Extract<KernelEvent, { kind: 'observation' }>,
): PartialRecord {
  const principal = event.principal;
  let delegationId: string | null = null;
  let ref;
  try {
    ref = validateEntityRef(event.ref, 'observation.ref');
  } catch (err) {
    return result('global', 'BLOCKED', 'INVALID_OBSERVATION', `Observation reference is malformed: ${String(err)}`);
  }
  const base = { entityRef: ref };

  let scope: string;
  try {
    scope = assertValidScope(event.scope, 'observation.scope');
  } catch (err) {
    return result('global', 'BLOCKED', 'INVALID_OBSERVATION', `Observation scope is malformed: ${String(err)}`, base);
  }
  let ownerId: string;
  try {
    ownerId = assertSafeId(event.ownerId, 'observation.ownerId');
  } catch (err) {
    return result(scope, 'BLOCKED', 'INVALID_OBSERVATION', `Observation ownerId is malformed: ${String(err)}`, base);
  }

  if (!canAccessScope(principal, scope)) {
    return result(scope, 'BLOCKED', 'SCOPE_DENIED', 'Principal lacks observation scope', base);
  }
  if (!event.evidenceId.trim()) {
    return result(scope, 'BLOCKED', 'MISSING_EVIDENCE', 'External observation requires an evidenceId', base);
  }
  if (!Number.isInteger(event.observedVersion) || event.observedVersion < 0) {
    return result(scope, 'BLOCKED', 'INVALID_VERSION', 'Observation version must be a non-negative integer', base);
  }

  if (!OBSERVATION_ROLES.has(principal.role)) {
    return result(scope, 'BLOCKED', 'ROLE_DENIED', `Role "${principal.role}" contributes read-only views`, base);
  }
  if (ownerId === principal.id) {
    if (event.onBehalfOf !== undefined && event.onBehalfOf !== principal.id) {
      return result(scope, 'BLOCKED', 'ENTITY_OWNER_MISMATCH', 'Observation onBehalfOf matches the reporting owner', base);
    }
  } else {
    const delegation = findObservationDelegation(
      draft.delegations,
      ownerId,
      principal.id,
      scope,
      event.proactiveNotify === true,
      runtime.now,
    );
    if (!delegation) {
      return result(scope, 'BLOCKED', 'ENTITY_OWNER_MISMATCH', 'Observation ownerId matches the principal or an active observation delegation', base);
    }
    if (event.onBehalfOf !== ownerId) {
      return result(scope, 'BLOCKED', 'ENTITY_OWNER_MISMATCH', 'Delegated observation declares onBehalfOf naming the delegating owner', base);
    }
    delegationId = delegation.delegationId;
  }
  if (!isPlainObject(event.data)) {
    return result(scope, 'BLOCKED', 'INVALID_OBSERVATION_DATA', 'Observation data must be a plain object', base);
  }

  let key: string;
  let nextData: Readonly<Record<string, unknown>>;
  let nextDataDigest: string;
  try {
    key = entityMapKey(ref);
    nextData = cloneFrozen(event.data);
    nextDataDigest = sha256Canonical(nextData);
  } catch (err) {
    return result(scope, 'BLOCKED', 'INVALID_OBSERVATION', `Observation is malformed: ${String(err)}`, base);
  }

  const existing = draft.entities[key];
  if (existing) {
    if (existing.ownerId !== ownerId || existing.scope !== scope) {
      return result(scope, 'BLOCKED', 'ENTITY_OWNERSHIP_CONFLICT', 'Observation changes entity owner or scope', base);
    }
    if (event.observedVersion < existing.version) {
      return result(scope, 'SILENT', 'STALE_OBSERVATION', 'Ignored stale observation with older version', {
        ...base,
        beforeVersion: existing.version,
      });
    }
    if (event.observedVersion === existing.version) {
      let existingDigest: string | null = null;
      try {
        existingDigest = sha256Canonical(existing.data);
      } catch {
        existingDigest = null;
      }
      if (existingDigest !== nextDataDigest) {
        return result(scope, 'BLOCKED', 'VERSION_DATA_CONFLICT', 'Same version reported with different data', base);
      }
      if (!event.proactiveNotify) {
        return result(scope, 'SILENT', 'NO_STATE_CHANGE', 'Observation matches the current snapshot', {
          ...base,
          beforeVersion: existing.version,
        });
      }
      // A proactive observation that repeats the current snapshot is a fresh notification attempt:
      // the interruption gate decides delivery and the stored entity stays untouched.
      return proactiveDecision(runtime, draft, scope, ownerId, event.reportKey, {
        ...base,
        ...(delegationId !== null ? { delegationId } : {}),
        beforeVersion: existing.version,
        afterVersion: existing.version,
        evidenceIds: [event.evidenceId],
      });
    }
  }

  draft.entities[key] = cloneFrozen({
    ref,
    version: event.observedVersion,
    ownerId,
    scope,
    data: nextData,
    observedAt: runtime.now,
  });

  const beforeVersion = existing?.version ?? null;
  const versions = {
    ...base,
    ...(delegationId !== null ? { delegationId } : {}),
    beforeVersion,
    afterVersion: event.observedVersion,
    evidenceIds: [event.evidenceId],
  };

  if (event.proactiveNotify) {
    return proactiveDecision(runtime, draft, scope, ownerId, event.reportKey, versions);
  }

  return result(scope, 'COMMIT', 'OBSERVATION_RECORDED', 'Observation recorded quietly', versions);
}
