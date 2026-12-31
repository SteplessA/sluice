/** Closed set of five outcome terminals for every processed event. */
export const TERMINALS = [
  'SILENT',
  'COMMIT',
  'DEFERRED',
  'HANDOVER',
  'BLOCKED',
] as const;

export type Terminal = (typeof TERMINALS)[number];

export const PRINCIPAL_ROLES = ['owner', 'collaborator', 'observer', 'system'] as const;
export type PrincipalRole = (typeof PRINCIPAL_ROLES)[number];

export const REVERSIBILITIES = ['reversible', 'compensatable', 'irreversible'] as const;
export type Reversibility = (typeof REVERSIBILITIES)[number];

export const IMPACT_LEVELS = ['low', 'medium', 'high'] as const;
export type ImpactLevel = (typeof IMPACT_LEVELS)[number];

export const PROPOSAL_STATUSES = [
  'pending',
  'executing',
  'executed',
  'rejected',
  'superseded',
  'expired',
  'failed',
  'uncertain',
] as const;
export type ProposalStatus = (typeof PROPOSAL_STATUSES)[number];

export interface Principal {
  readonly id: string;
  readonly role: PrincipalRole;
  readonly scopes: readonly string[];
}

export interface EntityRef {
  readonly adapterId: string;
  readonly entityType: string;
  readonly entityId: string;
}

export interface EntitySnapshot {
  readonly ref: EntityRef;
  readonly version: number;
  readonly ownerId: string;
  readonly scope: string;
  readonly data: Readonly<Record<string, unknown>>;
  readonly observedAt: string;
}

interface ParamFieldBase {
  /** Optional parameters may be omitted by callers; declared fields default to required. */
  readonly optional?: boolean;
}

export type ScalarParamFieldSpec =
  | (ParamFieldBase & {
      readonly type: 'string';
      readonly minLength?: number;
      readonly maxLength?: number;
      readonly enum?: readonly string[];
    })
  | (ParamFieldBase & {
      readonly type: 'integer';
      readonly min?: number;
      readonly max?: number;
    })
  | (ParamFieldBase & {
      readonly type: 'number';
      readonly min?: number;
      readonly max?: number;
    })
  | (ParamFieldBase & {
      readonly type: 'boolean';
    });

export type ParamFieldSpec =
  | ScalarParamFieldSpec
  | (ParamFieldBase & {
      readonly type: 'array';
      readonly maxItems: number;
      readonly items: ScalarParamFieldSpec;
    })
  | (ParamFieldBase & {
      readonly type: 'object';
      readonly maxProperties: number;
      readonly fields: Readonly<Record<string, ScalarParamFieldSpec>>;
    });

export type TargetEntityMode = 'existing' | 'create';

export interface ActionManifest {
  readonly adapterId: string;
  readonly actionName: string;
  readonly version: string;
  readonly description: string;
  readonly readOnly: boolean;
  readonly reversibility: Reversibility;
  readonly impact: ImpactLevel;
  readonly idempotent: boolean;
  readonly defaultScope: string;
  readonly targetEntity?: {
    readonly entityType: string;
    readonly idParam: string;
    /** 'existing' reads the target before execution; 'create' expects it absent before and present after. */
    readonly mode?: TargetEntityMode;
  };
  readonly params: Readonly<Record<string, ParamFieldSpec>>;
  readonly allowedRoles: readonly PrincipalRole[];
  readonly requiresApproval: boolean;
  readonly verifyMode?: 'present' | 'absent';
}

export interface ActionRequestEvent {
  readonly kind: 'action.request';
  readonly eventId: string;
  readonly idempotencyKey: string;
  readonly occurredAt: string;
  readonly source: string;
  readonly principal: Principal;
  readonly adapterId: string;
  readonly actionName: string;
  readonly args: Record<string, unknown>;
  readonly reason?: string;
  readonly supersedePending?: boolean;
}

export interface ProposalDecisionEvent {
  readonly kind: 'proposal.decision';
  readonly eventId: string;
  readonly idempotencyKey: string;
  readonly occurredAt: string;
  readonly source: string;
  readonly principal: Principal;
  readonly proposalId: string;
  readonly decision: 'approve' | 'reject';
  readonly expectedDigest?: string;
  readonly note?: string;
}

export interface ObservationEvent {
  readonly kind: 'observation';
  readonly eventId: string;
  readonly idempotencyKey: string;
  readonly occurredAt: string;
  readonly source: string;
  readonly principal: Principal;
  readonly ref: EntityRef;
  readonly observedVersion: number;
  readonly ownerId: string;
  readonly scope: string;
  readonly data: Record<string, unknown>;
  readonly evidenceId: string;
  /** Names the entity owner an authorised sensor reports for; requires an active delegation covering 'observation'. */
  readonly onBehalfOf?: string;
  readonly proactiveNotify?: boolean;
  readonly reportKey?: string;
}

/**
 * Expiring authority granted by an entity owner to another principal for named
 * actions and scopes. Delegations replace implicit role-wide bypasses.
 */
export interface Delegation {
  readonly delegationId: string;
  readonly fromOwnerId: string;
  readonly toPrincipalId: string;
  readonly scopes: readonly string[];
  readonly actions: readonly string[];
  readonly issuedAt: string;
  readonly expiresAt: string;
  readonly revokedAt: string | null;
  readonly reason: string;
}

export interface DelegationGrantEvent {
  readonly kind: 'delegation.grant';
  readonly eventId: string;
  readonly idempotencyKey: string;
  readonly occurredAt: string;
  readonly source: string;
  readonly principal: Principal;
  readonly toPrincipalId: string;
  readonly scopes: readonly string[];
  readonly actions: readonly string[];
  readonly expiresAt: string;
  readonly reason?: string;
}

export interface DelegationRevokeEvent {
  readonly kind: 'delegation.revoke';
  readonly eventId: string;
  readonly idempotencyKey: string;
  readonly occurredAt: string;
  readonly source: string;
  readonly principal: Principal;
  readonly delegationId: string;
  readonly note?: string;
}

export type KernelEvent =
  | ActionRequestEvent
  | ProposalDecisionEvent
  | ObservationEvent
  | DelegationGrantEvent
  | DelegationRevokeEvent;

export interface IdempotencyRecord {
  readonly principalId: string;
  readonly key: string;
  readonly fingerprint: string;
}

export interface Proposal {
  readonly id: string;
  readonly principalId: string;
  readonly requesterRole: PrincipalRole;
  readonly requesterScopes: readonly string[];
  readonly scope: string;
  readonly adapterId: string;
  readonly actionName: string;
  readonly manifestVersion: string;
  readonly args: Readonly<Record<string, unknown>>;
  readonly proposalDigest: string;
  readonly targetRef: EntityRef | null;
  readonly expectedEntityVersion: number | null;
  readonly beforeSnapshot: EntitySnapshot | null;
  readonly epoch: number;
  readonly reason: string;
  readonly status: ProposalStatus;
  readonly createdAt: string;
  readonly expiresAt: string;
  readonly resolvedAt: string | null;
  readonly resolvedBy: string | null;
  readonly resolutionNote: string | null;
  /** True once the proposal reaches a terminal state and its args and before-snapshot are redacted. */
  readonly redacted: boolean;
}

export interface ActionPermit {
  readonly permitId: string;
  readonly proposalId: string | null;
  readonly principalId: string;
  readonly scope: string;
  readonly adapterId: string;
  readonly actionName: string;
  readonly manifestVersion: string;
  readonly proposalDigest: string;
  readonly epoch: number;
  readonly issuedAt: string;
  readonly expiresAt: string;
  readonly consumedAt: string | null;
}

export interface VerificationResult {
  readonly checked: boolean;
  readonly ok: boolean;
  readonly afterVersion: number | null;
  readonly note: string;
}

export interface RunRecord {
  readonly seq: number;
  readonly runId: string;
  readonly eventId: string;
  readonly idempotencyKey: string;
  readonly occurredAt: string;
  readonly source: string;
  readonly principalId: string;
  readonly scope: string;
  readonly terminal: Terminal;
  readonly code: string;
  readonly summary: string;
  readonly proposalId: string | null;
  readonly permitId: string | null;
  /** Active owner delegation that authorised this run, when the actor acted on another owner's entity. */
  readonly delegationId: string | null;
  readonly entityRef: EntityRef | null;
  readonly beforeVersion: number | null;
  readonly afterVersion: number | null;
  readonly verification: VerificationResult | null;
  readonly evidenceIds: readonly string[];
  /** Hash of the previous run in the audit chain; null for the first run of a snapshot. */
  readonly prevHash: string | null;
  /** SHA-256 (or HMAC-SHA256 with integrityKey) over the run body plus prevHash. */
  readonly recordHash: string;
}

export {
  RESERVED_OBJECT_KEYS,
  isPlainObject,
  assertSafeId,
  assertIsoTimestamp,
  assertValidScope,
  assertValidScopeGrant,
  clonePlainJson,
  canonicalJson,
  sha256Canonical,
  deepFreeze,
  cloneFrozen,
  entityMapKey,
  epochMapKey,
  cloneSnapshot,
  cloneDetached,
  validateEntityRef,
  sameEntityRef,
  validateEntitySnapshot,
} from './values.js';
