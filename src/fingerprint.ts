import { sha256Hex, hmacSha256Hex } from './sha256.js';
import { canonicalJson } from './values.js';
import type { EntityRef, KernelEvent, PrincipalRole } from './ir.js';

export interface ProposalDigestPayload {
  readonly proposalId: string | null;
  readonly adapterId: string;
  readonly actionName: string;
  readonly manifestVersion: string;
  readonly principalId: string;
  readonly requesterRole: PrincipalRole;
  readonly requesterScopes: readonly string[];
  readonly scope: string;
  readonly epoch: number;
  readonly targetRef: EntityRef | null;
  readonly expectedEntityVersion: number | null;
  readonly args: Readonly<Record<string, unknown>>;
  readonly reason: string;
  readonly createdAt: string;
  readonly expiresAt: string | null;
}

/**
 * Binds every security-relevant proposal field (identity, action contract, target,
 * expected version, epoch, arguments, reason and validity window). When the kernel
 * is configured with an integrity key the digest is an HMAC keyed by that secret,
 * so a rewritten proposal cannot be given a matching digest and the kernel reports
 * the mismatch as TAMPERED_PROPOSAL.
 */
export function computeProposalDigest(payload: ProposalDigestPayload, integrityKey?: string): string {
  const canonical = canonicalJson(payload);
  return integrityKey ? hmacSha256Hex(integrityKey, canonical) : sha256Hex(canonical);
}

function safeCanonical(value: unknown): string {
  try {
    return canonicalJson(value);
  } catch {
    return JSON.stringify(value) ?? String(value);
  }
}

/** Stable event payload fingerprint used to bind an idempotency key to its original payload. */
export function eventFingerprint(event: KernelEvent): string {
  return sha256Hex(safeCanonical(eventPayload(event)));
}

const ENVELOPE_KEYS: ReadonlySet<string> = new Set(['eventId', 'idempotencyKey', 'occurredAt', 'source', 'principal']);

function eventPayload(event: KernelEvent): Record<string, unknown> {
  switch (event.kind) {
    case 'action.request':
      return ({
        kind: event.kind,
        adapterId: event.adapterId,
        actionName: event.actionName,
        args: event.args,
        reason: event.reason ?? null,
        supersedePending: event.supersedePending === true,
      });
    case 'proposal.decision':
      return ({
        kind: event.kind,
        proposalId: event.proposalId,
        decision: event.decision,
        expectedDigest: event.expectedDigest ?? null,
        note: event.note ?? null,
      });
    case 'observation':
      return ({
        kind: event.kind,
        ref: event.ref,
        observedVersion: event.observedVersion,
        ownerId: event.ownerId,
        scope: event.scope,
        data: event.data,
        evidenceId: event.evidenceId,
        onBehalfOf: event.onBehalfOf ?? null,
        proactiveNotify: event.proactiveNotify === true,
        reportKey: event.reportKey ?? null,
      });
    case 'delegation.grant':
      return ({
        kind: event.kind,
        toPrincipalId: event.toPrincipalId,
        scopes: event.scopes,
        actions: event.actions,
        expiresAt: event.expiresAt,
        reason: event.reason ?? null,
      });
    case 'delegation.revoke':
      return ({
        kind: event.kind,
        delegationId: event.delegationId,
        note: event.note ?? null,
      });
    default: {
      // Unknown kinds hash every payload field but drop per-delivery envelope metadata,
      // so a retried delivery still matches the fingerprint bound to its idempotency key.
      return Object.fromEntries(
        Object.entries(event as unknown as Record<string, unknown>).filter(([key]) => !ENVELOPE_KEYS.has(key)),
      );
    }
  }
}
