import {
  canonicalJson,
  cloneFrozen,
  entityMapKey,
  epochMapKey,
  type EntityRef,
  type KernelEvent,
  type Proposal,
} from './ir.js';
import { computeProposalDigest } from './fingerprint.js';
import { ArgValidationError, extractTargetRef, validateAndCloneArgs } from './manifest.js';
import { reserveActionBudget } from './ledger.js';
import { evaluatePolicySafely } from './policy.js';
import { issueAndConsumePermit, replaceProposal, safeExecute, verifyAfterExecution } from './execution.js';
import { canAccessScope, result, StorageWriteError, type KernelRuntime, type PartialRecord } from './runtime.js';
import { makeExecContext, readLiveEntity, reconcileFailure } from './live-read.js';
import { findActionDelegation } from './delegation.js';
import type { KernelSnapshot } from './store.js';

export async function handleActionRequest(
  runtime: KernelRuntime,
  draft: KernelSnapshot,
  event: Extract<KernelEvent, { kind: 'action.request' }>,
): Promise<PartialRecord> {
  const now = runtime.now;
  let delegationId: string | null = null;
  const manifest = runtime.registry.getManifest(event.adapterId, event.actionName);
  const capability = runtime.registry.getProvider(event.adapterId);
  if (!manifest || !capability) {
    return result('global', 'BLOCKED', 'UNKNOWN_ACTION', `Unknown action ${event.adapterId}.${event.actionName}`);
  }

  const scope = manifest.defaultScope;
  const principal = event.principal;
  const epochKey = epochMapKey(principal.id, scope);
  if (!canAccessScope(principal, scope)) {
    return result(scope, 'BLOCKED', 'SCOPE_DENIED', `Principal "${principal.id}" lacks scope "${scope}"`);
  }
  if (!manifest.allowedRoles.includes(principal.role)) {
    return result(scope, 'BLOCKED', 'ROLE_DENIED', `Role "${principal.role}" has no access to ${manifest.actionName}`);
  }

  let args: Readonly<Record<string, unknown>>;
  let targetRef: EntityRef | null;
  try {
    args = validateAndCloneArgs(manifest, event.args);
    targetRef = extractTargetRef(manifest, args);
  } catch (err) {
    if (err instanceof ArgValidationError) return result(scope, 'BLOCKED', err.code, err.message);
    return result(scope, 'BLOCKED', 'INVALID_TARGET_ID', err instanceof Error ? err.message : String(err));
  }

  if (!manifest.readOnly && !targetRef) {
    return result(scope, 'BLOCKED', 'INVALID_TARGET_ID', 'Mutating action requires a resolvable target entity');
  }
  const read = await readLiveEntity(capability, targetRef, principal);
  if (read.kind === 'error') {
    return result(scope, 'HANDOVER', 'UPSTREAM_READ_FAILED', `Failed to read entity: ${read.message}`, {
      entityRef: targetRef,
    });
  }
  if (read.kind === 'invalid') {
    return result(scope, 'HANDOVER', 'UPSTREAM_READ_INVALID', `Entity snapshot is malformed: ${read.message}`, {
      entityRef: targetRef,
    });
  }
  const liveEntity = read.snapshot;
  const isCreate = manifest.targetEntity?.mode === 'create';
  if (isCreate && liveEntity) {
    return result(scope, 'BLOCKED', 'ENTITY_ALREADY_EXISTS', `Target entity already exists: ${targetRef?.entityType}/${targetRef?.entityId}`, {
      entityRef: targetRef,
      beforeVersion: liveEntity.version,
    });
  }
  if (!isCreate && !liveEntity && !manifest.readOnly) {
    return result(scope, 'BLOCKED', 'ENTITY_NOT_FOUND', `Target entity not found: ${targetRef?.entityType}/${targetRef?.entityId}`, {
      entityRef: targetRef,
    });
  }
  if (liveEntity) {
    if (!canAccessScope(principal, liveEntity.scope)) {
      return result(scope, 'BLOCKED', 'SCOPE_DENIED', 'Principal lacks access to target entity scope', { entityRef: targetRef });
    }
    if (liveEntity.scope !== scope) {
      return result(scope, 'BLOCKED', 'SCOPE_DENIED', 'Entity scope differs from the action scope', { entityRef: targetRef });
    }
    const delegation =
      liveEntity.ownerId === principal.id ? null : findActionDelegation(draft, principal, liveEntity.ownerId, manifest, now);
    if (liveEntity.ownerId !== principal.id && !delegation) {
      return result(scope, 'BLOCKED', 'ENTITY_OWNER_MISMATCH', 'Principal owns the target entity or holds an active delegation for this action', {
        entityRef: targetRef,
      });
    }
    if (delegation) delegationId = delegation.delegationId;
    draft.entities[entityMapKey(targetRef!)] = liveEntity;
  }
  const delegated = delegationId !== null ? { delegationId } : {};

  const decision = evaluatePolicySafely(runtime.policyEvaluator, {
    principal,
    manifest,
    args,
    targetSnapshot: liveEntity,
    now,
  });
  if (decision.outcome === 'deny') {
    return result(scope, 'BLOCKED', decision.code, decision.reason, {
      entityRef: targetRef,
      beforeVersion: liveEntity?.version ?? null,
    });
  }

  if (event.supersedePending) {
    const nextEpoch = (draft.epochs[epochKey] ?? 0) + 1;
    draft.epochs[epochKey] = nextEpoch;
    for (const p of draft.proposals) {
      if (p.status === 'pending' && p.principalId === principal.id && p.scope === scope && p.epoch < nextEpoch) {
        replaceProposal(draft, {
          ...p,
          status: 'superseded',
          resolvedAt: now,
          resolutionNote: 'Superseded by a newer instruction',
        });
      }
    }
  }
  const currentEpoch = draft.epochs[epochKey] ?? 0;
  const baseDigest = {
    adapterId: manifest.adapterId,
    actionName: manifest.actionName,
    manifestVersion: manifest.version,
    principalId: principal.id,
    requesterRole: principal.role,
    requesterScopes: principal.scopes,
    scope,
    epoch: currentEpoch,
    targetRef,
    expectedEntityVersion: liveEntity?.version ?? null,
    args,
  };

  if (decision.outcome === 'require_approval') {
    const baseKey = canonicalJson(baseDigest);
    const duplicate = draft.proposals.find(
      (p) =>
        p.status === 'pending' &&
        canonicalJson({
          adapterId: p.adapterId,
          actionName: p.actionName,
          manifestVersion: p.manifestVersion,
          principalId: p.principalId,
          requesterRole: p.requesterRole,
          requesterScopes: p.requesterScopes,
          scope: p.scope,
          epoch: p.epoch,
          targetRef: p.targetRef,
          expectedEntityVersion: p.expectedEntityVersion,
          args: p.args,
        }) === baseKey,
    );
    if (duplicate) {
      return result(scope, 'DEFERRED', 'PROPOSAL_ALREADY_PENDING', `Awaiting confirmation: ${duplicate.reason}`, {
        proposalId: duplicate.id,
        entityRef: targetRef,
        beforeVersion: liveEntity?.version ?? null,
        ...delegated,
      });
    }
    const proposalId = runtime.newId('prop');
    const ttlMs = decision.ttlMs ?? runtime.policy.defaultProposalTtlMs;
    const createdAt = now;
    const expiresAt = new Date(Date.parse(createdAt) + ttlMs).toISOString();
    const reason = event.reason ?? decision.reason;
    const proposalDigest = computeProposalDigest(
      { ...baseDigest, proposalId, reason, createdAt, expiresAt },
      runtime.integrityKey,
    );
    const proposal: Proposal = cloneFrozen({
      id: proposalId,
      principalId: principal.id,
      requesterRole: principal.role,
      requesterScopes: principal.scopes,
      scope,
      adapterId: manifest.adapterId,
      actionName: manifest.actionName,
      manifestVersion: manifest.version,
      args,
      proposalDigest,
      targetRef,
      expectedEntityVersion: liveEntity?.version ?? null,
      beforeSnapshot: liveEntity,
      epoch: currentEpoch,
      reason,
      status: 'pending',
      createdAt,
      expiresAt,
      resolvedAt: null,
      resolvedBy: null,
      resolutionNote: null,
      redacted: false,
    });
    draft.proposals.push(proposal);
    return result(scope, 'DEFERRED', decision.code, `Awaiting confirmation: ${proposal.reason}`, {
      proposalId: proposal.id,
      entityRef: targetRef,
      beforeVersion: liveEntity?.version ?? null,
      ...delegated,
    });
  }

  let permitId: string | null = null;
  if (!manifest.readOnly) {
    const budget = reserveActionBudget(draft.ledger, runtime.policy, principal.id, now);
    if (!budget.ok) {
      return result(scope, 'HANDOVER', budget.code, budget.reason, { entityRef: targetRef, ...delegated });
    }
    draft.ledger = budget.next;
    const directDigest = computeProposalDigest(
      { ...baseDigest, proposalId: null, reason: event.reason ?? decision.reason, createdAt: now, expiresAt: null },
      runtime.integrityKey,
    );
    const permit = issueAndConsumePermit(draft, {
      permitId: runtime.newId('perm'),
      proposalId: null,
      principalId: principal.id,
      scope,
      manifest,
      proposalDigest: directDigest,
      epoch: currentEpoch,
      now,
      expiresAt: now,
    });
    permitId = permit.permitId;
    try {
      await runtime.persistIntent(draft);
    } catch (err) {
      if (!(err instanceof StorageWriteError)) throw err;
      return { ...result(scope, 'HANDOVER', 'INTENT_PERSISTENCE_FAILED', err.message), discardDraft: true };
    }
  }

  const execCtx = makeExecContext(runtime, draft, principal, manifest, permitId, null, liveEntity, targetRef, delegationId);
  const { exec } = await safeExecute(capability, manifest.actionName, args, execCtx);

  if (!manifest.readOnly) {
    if (!exec.ok) {
      const reconciled = await reconcileFailure(runtime, draft, scope, principal, targetRef, liveEntity, exec, 'direct');
      return { ...reconciled.partial, permitId, ...delegated };
    }
    const verify = await verifyAfterExecution({
      capability,
      principal,
      targetRef,
      verifyMode: manifest.verifyMode ?? 'present',
      expectedOwnerId: liveEntity?.ownerId ?? principal.id,
      exec,
      draft,
    });
    if (!verify.ok) {
      return result(scope, 'HANDOVER', 'VERIFICATION_FAILED', verify.note, {
        permitId,
        entityRef: targetRef,
        beforeVersion: liveEntity?.version ?? null,
        afterVersion: verify.afterVersion,
        verification: verify,
        evidenceIds: exec.evidenceIds ?? [],
        ...delegated,
      });
    }
    return result(scope, 'COMMIT', 'EXECUTED', `Executed ${manifest.adapterId}.${manifest.actionName}`, {
      permitId,
      ...delegated,
      entityRef: targetRef,
      beforeVersion: liveEntity?.version ?? null,
      afterVersion: verify.afterVersion,
      verification: verify,
      evidenceIds: exec.evidenceIds ?? [],
    });
  }

  if (!exec.ok) {
    return result(scope, 'HANDOVER', exec.errorCode ?? 'EXECUTION_FAILED', exec.errorMessage ?? 'Execution failed', {
      entityRef: targetRef,
      beforeVersion: liveEntity?.version ?? null,
      evidenceIds: exec.evidenceIds ?? [],
      ...delegated,
    });
  }
  return result(scope, 'COMMIT', 'EXECUTED', `Executed ${manifest.adapterId}.${manifest.actionName}`, {
    ...delegated,
    entityRef: targetRef,
    beforeVersion: liveEntity?.version ?? null,
    afterVersion: null,
    verification: { checked: false, ok: true, afterVersion: null, note: 'Read-only action returns data directly' },
    evidenceIds: exec.evidenceIds ?? [],
    output: exec.data,
  });
}
