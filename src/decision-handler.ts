import {
  entityMapKey,
  epochMapKey,
  sameEntityRef,
  type EntityRef,
  type EntitySnapshot,
  type KernelEvent,
  type Proposal,
} from './ir.js';
import { checkApprovalAuthority, requesterPrincipal, requesterStillAuthorized, verifyProposalIntegrity } from './authority.js';
import { executeApprovedMutation, executeReadOnlyProposal, isFloorApproval } from './execution-approval.js';
import { extractTargetRef, validateAndCloneArgs, type ActionManifest } from './manifest.js';
import { evaluatePolicySafely } from './policy.js';
import { readLiveEntity } from './live-read.js';
import { replaceProposal } from './execution.js';
import { findActionDelegation } from './delegation.js';
import { canAccessScope, result, type KernelRuntime, type PartialRecord } from './runtime.js';
import type { KernelSnapshot } from './store.js';

const MAX_CLOCK_SKEW_MS = 5 * 60_000;
const HEX64 = /^[0-9a-f]{64}$/;

type DecisionEvent = Extract<KernelEvent, { kind: 'proposal.decision' }>;

function resolve(draft: KernelSnapshot, proposal: Proposal, patch: Partial<Proposal>): void {
  replaceProposal(draft, { ...proposal, ...patch });
}

export async function handleProposalDecision(
  runtime: KernelRuntime,
  draft: KernelSnapshot,
  event: DecisionEvent,
): Promise<PartialRecord> {
  const proposal = draft.proposals.find((p) => p.id === event.proposalId);
  if (!proposal) {
    return result('global', 'BLOCKED', 'PROPOSAL_NOT_FOUND', `Proposal not found: ${event.proposalId}`);
  }
  const scope = proposal.scope;
  const now = runtime.now;
  const ids = { proposalId: proposal.id, entityRef: proposal.targetRef };
  const resolved = (patch: Partial<Proposal>) => resolve(draft, proposal, patch);

  if (!canAccessScope(event.principal, scope)) {
    return result(scope, 'BLOCKED', 'SCOPE_DENIED', 'Approver lacks access to proposal scope', ids);
  }
  const authorityError = checkApprovalAuthority(event.principal, proposal);
  if (authorityError) {
    return result(scope, 'BLOCKED', 'APPROVAL_UNAUTHORIZED', authorityError, ids);
  }
  if (proposal.status !== 'pending') {
    const code = proposal.status === 'superseded' ? 'STALE_EPOCH' : 'PROPOSAL_ALREADY_RESOLVED';
    const terminal = proposal.status === 'executing' || proposal.status === 'uncertain' ? 'HANDOVER' : 'BLOCKED';
    return result(scope, terminal, code, `Proposal status is ${proposal.status}`, ids);
  }
  if (event.decision !== 'approve' && event.decision !== 'reject') {
    return result(scope, 'BLOCKED', 'INVALID_DECISION', `Unsupported decision value: ${String(event.decision)}`, ids);
  }
  if (Date.parse(event.occurredAt) > Date.parse(now) + MAX_CLOCK_SKEW_MS) {
    return result(scope, 'BLOCKED', 'INVALID_EVENT_TIME', 'Decision timestamp is too far ahead of kernel clock', ids);
  }

  if (event.decision === 'reject') {
    resolved({
      status: 'rejected',
      resolvedAt: now,
      resolvedBy: event.principal.id,
      resolutionNote: event.note ?? 'Rejected by human',
    });
    return result(scope, 'BLOCKED', 'PROPOSAL_REJECTED', event.note ?? 'Proposal rejected by human', ids);
  }
  if (event.expectedDigest === undefined || event.expectedDigest.length === 0) {
    return result(scope, 'BLOCKED', 'MISSING_CONFIRMATION_DIGEST', 'Approval names the proposal digest shown for confirmation', ids);
  }
  if (!HEX64.test(event.expectedDigest)) {
    return result(scope, 'BLOCKED', 'INVALID_CONFIRMATION_DIGEST', 'Confirmation digest is a 64-character lowercase hex string', ids);
  }

  const epochKey = epochMapKey(proposal.principalId, scope);
  if (proposal.epoch !== (draft.epochs[epochKey] ?? 0)) {
    resolved({ status: 'superseded', resolvedAt: now, resolvedBy: event.principal.id, resolutionNote: 'Stale epoch' });
    return result(scope, 'BLOCKED', 'STALE_EPOCH', 'Proposal superseded by a newer turn epoch', ids);
  }
  if (Date.parse(now) > Date.parse(proposal.expiresAt)) {
    resolved({ status: 'expired', resolvedAt: now, resolvedBy: event.principal.id, resolutionNote: 'Proposal expired' });
    return result(scope, 'BLOCKED', 'PROPOSAL_EXPIRED', 'Proposal approval window expired', ids);
  }
  const integrity = verifyProposalIntegrity(runtime, proposal, event.expectedDigest);
  if (integrity) {
    if (integrity.tampered) {
      resolved({ status: 'failed', resolvedAt: now, resolvedBy: event.principal.id, resolutionNote: 'Proposal integrity check failed' });
    }
    return integrity.record;
  }

  const manifest = runtime.registry.getManifest(proposal.adapterId, proposal.actionName);
  const capability = runtime.registry.getProvider(proposal.adapterId);
  if (!manifest || !capability) {
    return result(scope, 'BLOCKED', 'UNKNOWN_ACTION', 'Adapter or action is not currently registered', ids);
  }
  if (manifest.version !== proposal.manifestVersion) {
    resolved({
      status: 'superseded',
      resolvedAt: now,
      resolvedBy: event.principal.id,
      resolutionNote: 'Action contract version changed before execution',
    });
    return result(scope, 'BLOCKED', 'MANIFEST_VERSION_CHANGED', 'Action contract version changed before execution', ids);
  }
  if (manifest.defaultScope !== proposal.scope) {
    resolved({
      status: 'superseded',
      resolvedAt: now,
      resolvedBy: event.principal.id,
      resolutionNote: 'Action scope changed before execution',
    });
    return result(scope, 'BLOCKED', 'MANIFEST_SCOPE_CHANGED', 'Action scope changed before execution', ids);
  }

  let args: Readonly<Record<string, unknown>>;
  try {
    args = validateAndCloneArgs(manifest, proposal.args);
  } catch (err) {
    return result(scope, 'BLOCKED', 'INVALID_ARGS', err instanceof Error ? err.message : String(err), ids);
  }
  const targetRef = extractTargetRef(manifest, args);
  if (!sameEntityRef(targetRef, proposal.targetRef)) {
    return result(scope, 'BLOCKED', 'TAMPERED_PROPOSAL', 'Re-derived target differs from the approved target', ids);
  }
  const authz = requesterStillAuthorized(proposal, manifest.allowedRoles);
  if (authz) {
    return result(scope, 'BLOCKED', 'ROLE_DENIED', authz, ids);
  }

  const read = await readLiveEntity(capability, targetRef, event.principal);
  if (read.kind === 'error') {
    return result(scope, 'HANDOVER', 'UPSTREAM_READ_FAILED', `Pre-commit read failed: ${read.message}`, ids);
  }
  if (read.kind === 'invalid') {
    return result(scope, 'HANDOVER', 'UPSTREAM_READ_INVALID', `Entity snapshot is malformed: ${read.message}`, ids);
  }
  const liveEntity = read.snapshot;
  const isCreate = manifest.targetEntity?.mode === 'create';
  const requester = requesterPrincipal(proposal);
  let delegationId: string | null = null;

  if (isCreate && liveEntity) {
    resolved({
      status: 'superseded',
      resolvedAt: now,
      resolvedBy: event.principal.id,
      resolutionNote: 'Target entity already exists before creation',
    });
    return result(scope, 'BLOCKED', 'ENTITY_ALREADY_EXISTS', 'Target entity already exists at confirmation time', {
      ...ids,
      beforeVersion: liveEntity.version,
    });
  }
  if (!isCreate && !liveEntity && !manifest.readOnly) {
    if (proposal.targetRef) {
      resolved({
        status: 'superseded',
        resolvedAt: now,
        resolvedBy: event.principal.id,
        resolutionNote: 'Target entity deleted',
      });
      return result(scope, 'BLOCKED', 'TARGET_DELETED', 'Target entity no longer exists', ids);
    }
    return result(scope, 'BLOCKED', 'ENTITY_NOT_FOUND', 'Target entity not found at execution time', ids);
  }

  if (liveEntity) {
    const stale = checkLiveEntity(proposal, liveEntity, manifest);
    if (stale) {
      if (stale.status) {
        resolved({
          status: stale.status,
          resolvedAt: now,
          resolvedBy: event.principal.id,
          resolutionNote: stale.summary,
        });
      }
      return result(scope, stale.terminal, stale.code, stale.summary, { ...ids, beforeVersion: liveEntity.version });
    }
    if (liveEntity.ownerId !== requester.id) {
      const delegation = findActionDelegation(draft, requester, liveEntity.ownerId, manifest, now);
      if (!delegation) {
        return result(scope, 'BLOCKED', 'ENTITY_OWNER_MISMATCH', 'Requester does not own the target and has no active delegation for this action', ids);
      }
      delegationId = delegation.delegationId;
    }
    draft.entities[entityMapKey(liveEntity.ref)] = liveEntity;
  }

  if (!manifest.readOnly && draft.permits.some((p) => p.proposalId === proposal.id)) {
    return result(scope, 'BLOCKED', 'PERMIT_ALREADY_ISSUED', 'A permit was already issued for this proposal', ids);
  }

  const policyDecision = evaluatePolicySafely(runtime.policyEvaluator, {
    principal: requester,
    manifest,
    args,
    targetSnapshot: liveEntity,
    now,
  });
  if (policyDecision.outcome === 'deny') {
    return result(scope, 'BLOCKED', policyDecision.code, policyDecision.reason, ids);
  }
  if (
    policyDecision.outcome === 'require_approval' &&
    !manifest.requiresApproval &&
    !manifest.readOnly &&
    !isFloorApproval(manifest, liveEntity)
  ) {
    return result(scope, 'BLOCKED', 'APPROVAL_INSUFFICIENT', policyDecision.reason, ids);
  }

  if (manifest.readOnly) {
    return executeReadOnlyProposal(runtime, draft, event.principal, proposal, manifest, args, delegationId);
  }
  return executeApprovedMutation(
    runtime,
    draft,
    event.principal,
    proposal,
    manifest,
    args,
    liveEntity,
    targetRef,
    delegationId,
    event.note,
  );
}

interface LiveCheck {
  readonly terminal: 'BLOCKED';
  readonly code: string;
  readonly summary: string;
  readonly status?: 'superseded';
}

function expectedEntityOwner(proposal: Proposal): string {
  return proposal.beforeSnapshot?.ownerId ?? proposal.principalId;
}

function checkLiveEntity(proposal: Proposal, live: EntitySnapshot, manifest: ActionManifest): LiveCheck | null {
  if (live.scope !== proposal.scope) {
    return { terminal: 'BLOCKED', code: 'SCOPE_DENIED', summary: 'Entity scope differs from the approved scope' };
  }
  if (live.ownerId !== expectedEntityOwner(proposal)) {
    return { terminal: 'BLOCKED', code: 'ENTITY_OWNER_MISMATCH', summary: 'Target entity owner changed' };
  }
  if (!manifest.readOnly && (proposal.expectedEntityVersion === null || live.version !== proposal.expectedEntityVersion)) {
    return {
      terminal: 'BLOCKED',
      code: 'STALE_ENTITY_VERSION',
      summary: `Entity changed externally (v${String(proposal.expectedEntityVersion)} -> v${live.version})`,
      status: 'superseded',
    };
  }
  return null;
}

export type { EntityRef };
