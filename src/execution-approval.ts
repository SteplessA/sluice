import { issueAndConsumePermit, replaceProposal, safeExecute, verifyAfterExecution } from './execution.js';
import { reserveActionBudget } from './ledger.js';
import { requesterPrincipal } from './authority.js';
import { makeExecContext, reconcileFailure } from './live-read.js';
import { result, StorageWriteError, type KernelRuntime, type PartialRecord } from './runtime.js';
import type { KernelSnapshot } from './store.js';
import type { ActionManifest, CapabilityProvider } from './manifest.js';
import type { EntityRef, EntitySnapshot, Principal, Proposal } from './ir.js';

/** Recognition of actions whose manifest or live state already warrants explicit confirmation. */
export function isFloorApproval(
  manifest: ActionManifest,
  target: { readonly data: Readonly<Record<string, unknown>> } | null,
): boolean {
  return manifest.reversibility === 'irreversible' || manifest.impact === 'high' || target?.data.locked === true;
}

export async function executeReadOnlyProposal(
  runtime: KernelRuntime,
  draft: KernelSnapshot,
  approver: Principal,
  proposal: Proposal,
  manifest: ActionManifest,
  args: Readonly<Record<string, unknown>>,
  delegationId: string | null = null,
): Promise<PartialRecord> {
  const capability = runtime.registry.getProvider(manifest.adapterId);
  if (!capability) {
    return result(proposal.scope, 'BLOCKED', 'UNKNOWN_ACTION', 'Adapter is not currently registered', { proposalId: proposal.id });
  }
  const requester = requesterPrincipal(proposal);
  const ctx = makeExecContext(runtime, draft, requester, manifest, null, proposal.id, null, null, delegationId);
  const { exec } = await safeExecute(capability, manifest.actionName, args, ctx);
  if (!exec.ok) {
    return result(proposal.scope, 'HANDOVER', exec.errorCode ?? 'EXECUTION_FAILED', exec.errorMessage ?? 'Execution failed', {
      proposalId: proposal.id,
      evidenceIds: exec.evidenceIds ?? [],
    });
  }
  replaceProposal(draft, {
    ...proposal,
    status: 'executed',
    resolvedAt: runtime.now,
    resolvedBy: approver.id,
    resolutionNote: 'Read-only action answered',
  });
  return result(proposal.scope, 'COMMIT', 'PROPOSAL_EXECUTED', `Approved read-only action ${manifest.adapterId}.${manifest.actionName}`, {
    proposalId: proposal.id,
    evidenceIds: exec.evidenceIds ?? [],
    ...(delegationId !== null ? { delegationId } : {}),
    output: exec.data,
  });
}

export async function executeApprovedMutation(
  runtime: KernelRuntime,
  draft: KernelSnapshot,
  approver: Principal,
  proposal: Proposal,
  manifest: ActionManifest,
  args: Readonly<Record<string, unknown>>,
  liveEntity: EntitySnapshot | null,
  targetRef: EntityRef | null,
  delegationId: string | null = null,
  note?: string,
): Promise<PartialRecord> {
  const capability: CapabilityProvider | null = runtime.registry.getProvider(manifest.adapterId);
  if (!capability) {
    return result(proposal.scope, 'BLOCKED', 'UNKNOWN_ACTION', 'Adapter is not currently registered', { proposalId: proposal.id });
  }
  const scope = proposal.scope;
  const now = runtime.now;
  const budget = reserveActionBudget(draft.ledger, runtime.policy, proposal.principalId, now);
  if (!budget.ok) {
    return result(scope, 'HANDOVER', budget.code, budget.reason, { proposalId: proposal.id, entityRef: targetRef });
  }
  draft.ledger = budget.next;
  const permit = issueAndConsumePermit(draft, {
    permitId: runtime.newId('perm'),
    proposalId: proposal.id,
    principalId: proposal.principalId,
    scope,
    manifest,
    proposalDigest: proposal.proposalDigest,
    epoch: proposal.epoch,
    now,
    expiresAt: proposal.expiresAt,
  });
  const executing: Proposal = {
    ...proposal,
    status: 'executing',
    resolvedAt: now,
    resolvedBy: approver.id,
    resolutionNote: 'Execution in progress',
  };
  replaceProposal(draft, executing);
  try {
    await runtime.persistIntent(draft);
  } catch (err) {
    if (!(err instanceof StorageWriteError)) throw err;
    return {
      ...result(scope, 'HANDOVER', 'INTENT_PERSISTENCE_FAILED', err.message, { proposalId: proposal.id, entityRef: targetRef }),
      discardDraft: true,
    };
  }

  const requester = requesterPrincipal(proposal);
  const ctx = makeExecContext(runtime, draft, requester, manifest, permit.permitId, proposal.id, liveEntity, targetRef, delegationId);
  const { exec } = await safeExecute(capability, manifest.actionName, args, ctx);
  if (!exec.ok) {
    const outcome = await reconcileFailure(runtime, draft, scope, requester, targetRef, liveEntity, exec, 'approval');
    replaceProposal(draft, {
      ...executing,
      status: outcome.uncertain ? 'uncertain' : 'failed',
      resolvedAt: now,
      resolvedBy: approver.id,
      resolutionNote: outcome.uncertain
        ? `Execution outcome uncertain: ${outcome.verificationNote}`
        : exec.errorMessage ?? 'Execution failed',
    });
    return { ...outcome.partial, proposalId: proposal.id, permitId: permit.permitId, ...(delegationId !== null ? { delegationId } : {}) };
  }

  const verify = await verifyAfterExecution({
    capability,
    principal: requester,
    targetRef,
    verifyMode: manifest.verifyMode ?? 'present',
    expectedOwnerId: liveEntity?.ownerId ?? proposal.beforeSnapshot?.ownerId ?? proposal.principalId,
    exec,
    draft,
  });
  replaceProposal(draft, {
    ...executing,
    status: verify.ok ? 'executed' : 'uncertain',
    resolvedAt: now,
    resolvedBy: approver.id,
    resolutionNote: verify.ok ? note ?? 'Approved and executed' : `Executed but verification flagged: ${verify.note}`,
  });
  if (!verify.ok) {
    return result(scope, 'HANDOVER', 'VERIFICATION_FAILED', verify.note, {
      proposalId: proposal.id,
      permitId: permit.permitId,
      entityRef: targetRef,
      beforeVersion: liveEntity?.version ?? null,
      afterVersion: verify.afterVersion,
      verification: verify,
      evidenceIds: exec.evidenceIds ?? [],
      ...(delegationId !== null ? { delegationId } : {}),
    });
  }
  return result(scope, 'COMMIT', 'PROPOSAL_EXECUTED', `Approved and executed ${manifest.adapterId}.${manifest.actionName}`, {
    proposalId: proposal.id,
    permitId: permit.permitId,
    entityRef: targetRef,
    beforeVersion: liveEntity?.version ?? null,
    afterVersion: verify.afterVersion,
    verification: verify,
    evidenceIds: exec.evidenceIds ?? [],
    ...(delegationId !== null ? { delegationId } : {}),
  });
}
