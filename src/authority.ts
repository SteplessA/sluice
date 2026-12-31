import { canAccessScope, result, type KernelRuntime, type PartialRecord } from './runtime.js';
import { computeProposalDigest } from './fingerprint.js';
import type { Principal, Proposal } from './ir.js';

/**
 * Approval authority rules (the decision handler checks the approver's scope grants first):
 * - An entity-bound proposal is confirmed by the owner of the target entity. This covers
 *   owner requests on their own entity as well as collaborator and automation requests
 *   that act under an active, scoped delegation.
 * - A creation request has no prior entity owner. An owner request is confirmed by that
 *   same owner; a collaborator or automation request is confirmed by any owner whose
 *   scope grants cover the proposal scope.
 * - Every approver acts with the owner role; other roles contribute read-only views and
 *   observations.
 */
export function checkApprovalAuthority(approver: Principal, proposal: Proposal): string | null {
  if (approver.role !== 'owner') {
    return `Proposals are confirmed by an owner; role "${approver.role}" contributes read-only views and observations`;
  }
  const entityOwner = proposal.beforeSnapshot?.ownerId ?? null;
  if (entityOwner !== null) {
    return approver.id === entityOwner ? null : `Owner "${entityOwner}" confirms this proposal`;
  }
  if (proposal.requesterRole === 'owner') {
    return approver.id === proposal.principalId ? null : `Owner "${proposal.principalId}" confirms this proposal`;
  }
  return null;
}

export interface IntegrityFailure {
  readonly tampered: boolean;
  readonly record: PartialRecord;
}

export interface ProposalDigestFields {
  readonly proposalId: string;
  readonly adapterId: string;
  readonly actionName: string;
  readonly manifestVersion: string;
  readonly principalId: string;
  readonly requesterRole: Proposal['requesterRole'];
  readonly requesterScopes: readonly string[];
  readonly scope: string;
  readonly epoch: number;
  readonly targetRef: Proposal['targetRef'];
  readonly expectedEntityVersion: number | null;
  readonly args: Readonly<Record<string, unknown>>;
  readonly reason: string;
  readonly createdAt: string;
  readonly expiresAt: string;
}

export function proposalDigestFields(proposal: Proposal): ProposalDigestFields {
  return {
    proposalId: proposal.id,
    adapterId: proposal.adapterId,
    actionName: proposal.actionName,
    manifestVersion: proposal.manifestVersion,
    principalId: proposal.principalId,
    requesterRole: proposal.requesterRole,
    requesterScopes: proposal.requesterScopes,
    scope: proposal.scope,
    epoch: proposal.epoch,
    targetRef: proposal.targetRef,
    expectedEntityVersion: proposal.expectedEntityVersion,
    args: proposal.args,
    reason: proposal.reason,
    createdAt: proposal.createdAt,
    expiresAt: proposal.expiresAt,
  };
}

/** Verifies the stored proposal against its integrity digest and optional caller confirmation digest. */
export function verifyProposalIntegrity(
  runtime: KernelRuntime,
  proposal: Proposal,
  expectedDigest: string,
): IntegrityFailure | null {
  const scope = proposal.scope;
  let recomputed: string;
  try {
    recomputed = computeProposalDigest(proposalDigestFields(proposal), runtime.integrityKey);
  } catch (err) {
    return {
      tampered: true,
      record: result(scope, 'BLOCKED', 'TAMPERED_PROPOSAL', `Stored proposal failed verification: ${String(err)}`, {
        proposalId: proposal.id,
      }),
    };
  }
  if (recomputed !== proposal.proposalDigest) {
    return {
      tampered: true,
      record: result(scope, 'BLOCKED', 'TAMPERED_PROPOSAL', 'Proposal integrity digest mismatch (possible tampering)', {
        proposalId: proposal.id,
      }),
    };
  }
  if (expectedDigest !== proposal.proposalDigest) {
    return {
      tampered: false,
      record: result(scope, 'BLOCKED', 'DIGEST_MISMATCH', 'Caller-supplied confirmation digest does not match proposal', {
        proposalId: proposal.id,
      }),
    };
  }
  return null;
}

export function requesterPrincipal(proposal: Proposal): Principal {
  return {
    id: proposal.principalId,
    role: proposal.requesterRole,
    scopes: proposal.requesterScopes,
  };
}

export function requesterStillAuthorized(proposal: Proposal, allowedRoles: readonly Principal['role'][]): string | null {
  if (!allowedRoles.includes(proposal.requesterRole)) {
    return `Requester role "${proposal.requesterRole}" is no longer allowed for this action`;
  }
  if (!canAccessScope(requesterPrincipal(proposal), proposal.scope)) {
    return 'Requester scope grant no longer covers this action scope';
  }
  return null;
}
