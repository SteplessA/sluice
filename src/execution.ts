import {
  cloneFrozen,
  entityMapKey,
  isPlainObject,
  sameEntityRef,
  validateEntitySnapshot,
  validateEntityRef,
  type ActionPermit,
  type EntityRef,
  type EntitySnapshot,
  type Principal,
  type Proposal,
  type VerificationResult,
} from './ir.js';
import type { ActionExecutionContext, ActionExecutionResult, CapabilityProvider } from './manifest.js';
import type { KernelSnapshot } from './store.js';
import { result, type PartialRecord } from './runtime.js';

export interface PermitInput {
  readonly permitId: string;
  readonly proposalId: string | null;
  readonly principalId: string;
  readonly scope: string;
  readonly manifest: { readonly adapterId: string; readonly actionName: string; readonly version: string };
  readonly proposalDigest: string;
  readonly epoch: number;
  readonly now: string;
  readonly expiresAt: string;
}

export function issueAndConsumePermit(draft: KernelSnapshot, input: PermitInput): ActionPermit {
  const permit: ActionPermit = cloneFrozen({
    permitId: input.permitId,
    proposalId: input.proposalId,
    principalId: input.principalId,
    scope: input.scope,
    adapterId: input.manifest.adapterId,
    actionName: input.manifest.actionName,
    manifestVersion: input.manifest.version,
    proposalDigest: input.proposalDigest,
    epoch: input.epoch,
    issuedAt: input.now,
    expiresAt: input.expiresAt,
    consumedAt: input.now,
  });
  draft.permits.push(permit);
  return permit;
}

/** Normalizes an adapter result into a frozen, strictly validated structure. */
export function normalizeExecutionResult(raw: unknown): ActionExecutionResult {
  if (!isPlainObject(raw) || typeof raw.ok !== 'boolean') {
    return { ok: false, errorCode: 'ADAPTER_INVALID_RESULT', errorMessage: 'Adapter returned a malformed execution result' };
  }
  const out: {
    ok: boolean;
    data?: Readonly<Record<string, unknown>>;
    affectedRef?: EntityRef | null;
    afterVersion?: number | null;
    evidenceIds?: readonly string[];
    errorCode?: string;
    errorMessage?: string;
  } = { ok: raw.ok };
  if (raw.ok && raw.data !== undefined) {
    if (typeof raw.data !== 'object' || raw.data === null || Array.isArray(raw.data)) {
      return { ok: false, errorCode: 'ADAPTER_INVALID_RESULT', errorMessage: 'Adapter result data must be a plain object' };
    }
    try {
      out.data = cloneFrozen(raw.data) as Readonly<Record<string, unknown>>;
    } catch (err) {
      return { ok: false, errorCode: 'ADAPTER_INVALID_RESULT', errorMessage: `Adapter result data is not plain JSON: ${String(err)}` };
    }
  }
  if (raw.affectedRef !== undefined && raw.affectedRef !== null) {
    try {
      out.affectedRef = validateEntityRef(raw.affectedRef, 'result.affectedRef');
    } catch (err) {
      return { ok: false, errorCode: 'ADAPTER_INVALID_RESULT', errorMessage: `Adapter affectedRef is invalid: ${String(err)}` };
    }
  } else if (raw.affectedRef === null) {
    out.affectedRef = null;
  }
  if (raw.afterVersion !== undefined) {
    if (raw.afterVersion !== null && (typeof raw.afterVersion !== 'number' || !Number.isInteger(raw.afterVersion) || raw.afterVersion < 0)) {
      return { ok: false, errorCode: 'ADAPTER_INVALID_RESULT', errorMessage: 'Adapter afterVersion must be a non-negative integer or null' };
    }
    out.afterVersion = raw.afterVersion;
  }
  if (raw.evidenceIds !== undefined) {
    if (!Array.isArray(raw.evidenceIds) || !raw.evidenceIds.every((id) => typeof id === 'string' && id.trim().length > 0)) {
      return { ok: false, errorCode: 'ADAPTER_INVALID_RESULT', errorMessage: 'Adapter evidenceIds must be an array of non-empty strings' };
    }
    out.evidenceIds = cloneFrozen(raw.evidenceIds);
  }
  if (!raw.ok) {
    out.errorCode = typeof raw.errorCode === 'string' && raw.errorCode.trim() ? raw.errorCode : 'EXECUTION_FAILED';
    out.errorMessage = typeof raw.errorMessage === 'string' ? raw.errorMessage : 'Execution failed';
  }
  return out;
}

export async function safeExecute(
  capability: CapabilityProvider,
  actionName: string,
  args: Readonly<Record<string, unknown>>,
  ctx: ActionExecutionContext,
): Promise<{ exec: ActionExecutionResult; threw: boolean }> {
  try {
    const raw: unknown = await capability.execute(actionName, args, ctx);
    return { exec: normalizeExecutionResult(raw), threw: false };
  } catch (err) {
    return {
      exec: { ok: false, errorCode: 'ADAPTER_THREW', errorMessage: err instanceof Error ? err.message : String(err) },
      threw: true,
    };
  }
}

export interface VerifyInput {
  readonly capability: CapabilityProvider;
  readonly principal: Principal;
  readonly targetRef: EntityRef | null;
  readonly verifyMode: 'present' | 'absent';
  readonly expectedOwnerId: string;
  readonly exec: ActionExecutionResult;
  readonly draft: KernelSnapshot;
}

/**
 * Re-reads external truth after a mutation. The approved targetRef is authoritative:
 * an adapter-reported affectedRef that differs is treated as a verification failure.
 */
export async function verifyAfterExecution(input: VerifyInput): Promise<VerificationResult> {
  const { capability, principal, targetRef, verifyMode, expectedOwnerId, exec, draft } = input;
  try {
    if (!targetRef) {
      return { checked: false, ok: false, afterVersion: null, note: 'Mutating action has no target entity to verify' };
    }
    if (exec.affectedRef && !sameEntityRef(exec.affectedRef, targetRef)) {
      return {
        checked: true,
        ok: false,
        afterVersion: null,
        note: 'Adapter reported an affectedRef outside the approved targetRef',
      };
    }
    let rawAfter: unknown;
    try {
      rawAfter = await capability.readEntity(targetRef, principal);
    } catch (err) {
      return { checked: true, ok: false, afterVersion: null, note: `Post-execution read failed: ${String(err)}` };
    }
    const key = entityMapKey(targetRef);

    if (verifyMode === 'absent') {
      if (rawAfter === null || rawAfter === undefined) {
        delete draft.entities[key];
        return { checked: true, ok: true, afterVersion: null, note: 'Verified entity absent after execution' };
      }
      const existsAfter = validateEntitySnapshot(rawAfter, 'post-execution EntitySnapshot');
      if (!sameEntityRef(existsAfter.ref, targetRef)) {
        return { checked: true, ok: false, afterVersion: null, note: 'Post-execution snapshot describes a different entity' };
      }
      draft.entities[key] = existsAfter;
      return {
        checked: true,
        ok: false,
        afterVersion: existsAfter.version,
        note: `Entity still exists after execution at v${existsAfter.version}`,
      };
    }

    if (rawAfter === null || rawAfter === undefined) {
      delete draft.entities[key];
      return { checked: true, ok: false, afterVersion: null, note: 'Entity missing after execution' };
    }
    const after = validateEntitySnapshot(rawAfter, 'post-execution EntitySnapshot');
    if (!sameEntityRef(after.ref, targetRef)) {
      return { checked: true, ok: false, afterVersion: null, note: 'Post-execution snapshot describes a different entity' };
    }
    if (after.ownerId !== expectedOwnerId) {
      return { checked: true, ok: false, afterVersion: after.version, note: 'Post-execution snapshot owner differs from approved owner' };
    }
    draft.entities[key] = after;
    const versionMatches = exec.afterVersion === undefined || exec.afterVersion === after.version;
    return {
      checked: true,
      ok: versionMatches,
      afterVersion: after.version,
      note: versionMatches
        ? `Verified external state at v${after.version}`
        : `Version mismatch: adapter reported ${String(exec.afterVersion)}, read v${after.version}`,
    };
  } catch (err) {
    return { checked: true, ok: false, afterVersion: null, note: `Verification failed: ${String(err)}` };
  }
}

export interface ReconcileInput {
  readonly capability: CapabilityProvider;
  readonly principal: Principal;
  readonly targetRef: EntityRef;
  readonly before: EntitySnapshot | null;
  readonly draft: KernelSnapshot;
}

export interface ReconcileResult {
  readonly uncertain: boolean;
  readonly pointInTime: boolean;
  readonly snapshot: EntitySnapshot | null;
  readonly verification: VerificationResult;
}

/** After an adapter error, checks whether external state changed so partial success is surfaced honestly. */
export async function reconcileAfterFailure(input: ReconcileInput): Promise<ReconcileResult> {
  const { capability, principal, targetRef, before, draft } = input;
  let rawAfter: unknown;
  try {
    rawAfter = await capability.readEntity(targetRef, principal);
  } catch (err) {
    return {
      uncertain: true,
      pointInTime: false,
      snapshot: null,
      verification: { checked: false, ok: false, afterVersion: null, note: `Reconciliation read failed: ${String(err)}` },
    };
  }
  if (rawAfter === null || rawAfter === undefined) {
    delete draft.entities[entityMapKey(targetRef)];
    const changed = before !== null;
    return {
      uncertain: changed,
      pointInTime: changed,
      snapshot: null,
      verification: {
        checked: true,
        ok: !changed,
        afterVersion: null,
        note: changed ? 'Entity absent after adapter error (state changed)' : 'Entity remained absent after adapter error',
      },
    };
  }
  try {
    const after = validateEntitySnapshot(rawAfter, 'reconciliation EntitySnapshot');
    if (!sameEntityRef(after.ref, targetRef)) {
      return {
        uncertain: true,
        pointInTime: false,
        snapshot: null,
        verification: { checked: false, ok: false, afterVersion: null, note: 'Reconciliation snapshot describes a different entity' },
      };
    }
    draft.entities[entityMapKey(targetRef)] = after;
    const changed = before === null || before.version !== after.version;
    return {
      uncertain: changed,
      pointInTime: true,
      snapshot: after,
      verification: {
        checked: true,
        ok: !changed,
        afterVersion: after.version,
        note: changed
          ? `Version changed during failed execution (v${before?.version ?? 'absent'} -> v${after.version})`
          : 'External state unchanged after adapter error',
      },
    };
  } catch (err) {
    return {
      uncertain: true,
      pointInTime: false,
      snapshot: null,
      verification: { checked: false, ok: false, afterVersion: null, note: `Reconciliation snapshot invalid: ${String(err)}` },
    };
  }
}

export function replaceProposal(draft: KernelSnapshot, updated: Proposal): void {
  const idx = draft.proposals.findIndex((p) => p.id === updated.id);
  if (idx < 0) return;
  const terminal = updated.status !== 'pending' && updated.status !== 'executing';
  const stored: Proposal = terminal
    ? { ...updated, redacted: true, args: {}, beforeSnapshot: null }
    : updated;
  draft.proposals[idx] = cloneFrozen(stored);
}

/** Surfaces an unexpected kernel error; an executing proposal becomes a redacted `uncertain` record. */
export function containExecutingError(draft: KernelSnapshot, now: string, err: unknown): PartialRecord {
  const message = err instanceof Error ? err.message : String(err);
  const proposal = draft.proposals.find((p) => p.status === 'executing');
  if (proposal) {
    replaceProposal(draft, {
      ...proposal,
      status: 'uncertain',
      resolvedAt: now,
      resolutionNote: `Kernel error during execution: ${message}`,
    });
    return result(proposal.scope, 'HANDOVER', 'INTERNAL_ERROR', `Unexpected kernel error during execution: ${message}`, {
      proposalId: proposal.id,
      entityRef: proposal.targetRef,
    });
  }
  return result('global', 'HANDOVER', 'INTERNAL_ERROR', `Unexpected kernel error: ${message}`);
}
