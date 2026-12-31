import {
  type ActionExecutionContext,
  type ActionManifest,
  type CapabilityProvider,
} from './manifest.js';
import {
  validateEntitySnapshot,
  type EntityRef,
  type EntitySnapshot,
  type Principal,
} from './ir.js';
import { reconcileAfterFailure } from './execution.js';
import { result, type KernelRuntime, type PartialRecord } from './runtime.js';
import type { KernelSnapshot } from './store.js';

export type LiveRead =
  | { kind: 'ok'; snapshot: EntitySnapshot | null }
  | { kind: 'error'; message: string }
  | { kind: 'invalid'; message: string };

export async function readLiveEntity(
  provider: Pick<CapabilityProvider, 'readEntity'> | null,
  ref: EntityRef | null,
  principal: Principal,
): Promise<LiveRead> {
  if (!ref) return { kind: 'ok', snapshot: null };
  let raw: unknown;
  try {
    raw = await provider?.readEntity(ref, principal);
  } catch (err) {
    return { kind: 'error', message: err instanceof Error ? err.message : String(err) };
  }
  if (raw === null || raw === undefined) return { kind: 'ok', snapshot: null };
  try {
    const snapshot = validateEntitySnapshot(raw, 'live EntitySnapshot');
    if (snapshot.ref.adapterId !== ref.adapterId || snapshot.ref.entityType !== ref.entityType || snapshot.ref.entityId !== ref.entityId) {
      return { kind: 'invalid', message: 'Snapshot ref does not match requested entity' };
    }
    return { kind: 'ok', snapshot };
  } catch (err) {
    return { kind: 'invalid', message: err instanceof Error ? err.message : String(err) };
  }
}

export function makeExecContext(
  runtime: KernelRuntime,
  draft: KernelSnapshot,
  principal: Principal,
  manifest: ActionManifest,
  permitId: string | null,
  proposalId: string | null,
  targetSnapshot: EntitySnapshot | null,
  targetRef: EntityRef | null,
  delegationId: string | null = null,
): ActionExecutionContext {
  return {
    principal,
    permitId,
    proposalId,
    manifestVersion: manifest.version,
    targetSnapshot,
    now: runtime.now,
    ...(delegationId !== null ? { delegationId } : {}),
    verifyPermit: () => {
      if (!permitId) return false;
      return draft.permits.some((p) => {
        if (p.permitId !== permitId) return false;
        if (targetRef) {
          return p.adapterId === targetRef.adapterId && p.actionName === manifest.actionName;
        }
        return p.adapterId === manifest.adapterId && p.actionName === manifest.actionName;
      });
    },
  };
}

interface FailureExec {
  readonly ok: boolean;
  readonly errorCode?: string;
  readonly errorMessage?: string;
  readonly evidenceIds?: readonly string[];
}

export async function reconcileFailure(
  runtime: KernelRuntime,
  draft: KernelSnapshot,
  scope: string,
  principal: Principal,
  targetRef: EntityRef | null,
  before: EntitySnapshot | null,
  exec: FailureExec,
  mode: 'direct' | 'approval',
): Promise<{ partial: PartialRecord; uncertain: boolean; verificationNote: string; afterVersion: number | null }> {
  const adapterError = exec.errorCode ?? 'EXECUTION_FAILED';
  const adapterMessage = exec.errorMessage ?? 'Execution failed';
  if (!targetRef) {
    return {
      partial: result(scope, 'HANDOVER', adapterError, adapterMessage),
      uncertain: false,
      verificationNote: 'No target entity to reconcile',
      afterVersion: null,
    };
  }
  const capability = runtime.registry.getProvider(targetRef.adapterId);
  if (!capability) {
    return {
      partial: result(scope, 'HANDOVER', adapterError, adapterMessage),
      uncertain: true,
      verificationNote: 'Adapter unavailable for reconciliation',
      afterVersion: null,
    };
  }
  const reconciled = await reconcileAfterFailure({ capability, principal, targetRef, before, draft });
  const afterVersion = reconciled.pointInTime ? reconciled.verification.afterVersion : null;
  if (reconciled.uncertain) {
    const partial = result(
      scope,
      'HANDOVER',
      mode === 'approval' ? adapterError : 'EXECUTION_UNCERTAIN',
      `${adapterMessage} (${reconciled.verification.note})`,
      {
        entityRef: targetRef,
        beforeVersion: before?.version ?? null,
        afterVersion,
        verification: reconciled.verification,
        evidenceIds: exec.evidenceIds ?? [],
      },
    );
    return { partial, uncertain: true, verificationNote: reconciled.verification.note, afterVersion };
  }
  const partial = result(scope, 'HANDOVER', adapterError, adapterMessage, {
    entityRef: targetRef,
    beforeVersion: before?.version ?? null,
    afterVersion,
    verification: reconciled.verification,
    evidenceIds: exec.evidenceIds ?? [],
  });
  return { partial, uncertain: false, verificationNote: reconciled.verification.note, afterVersion };
}

