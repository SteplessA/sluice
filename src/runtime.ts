import {
  PRINCIPAL_ROLES,
  assertSafeId,
  assertValidScopeGrant,
  isPlainObject,
  type EntityRef,
  type Principal,
  type RunRecord,
  type VerificationResult,
} from './ir.js';
import type { AdapterRegistry, PolicyEvaluator } from './manifest.js';
import type { LedgerPolicy } from './ledger.js';
import type { KernelSnapshot } from './store.js';

export interface PartialRecord {
  scope: string;
  terminal: RunRecord['terminal'];
  code: string;
  summary: string;
  proposalId?: string | null;
  permitId?: string | null;
  delegationId?: string | null;
  entityRef?: EntityRef | null;
  beforeVersion?: number | null;
  afterVersion?: number | null;
  verification?: VerificationResult | null;
  evidenceIds?: readonly string[];
  /** Tells the kernel to discard uncommitted draft mutations (used when write-ahead persistence fails). */
  discardDraft?: boolean;
  /** Payload returned by an adapter for direct or approved read-only queries. */
  output?: Readonly<Record<string, unknown>>;
}

export interface KernelRuntime {
  /** Kernel-trusted clock reading for this event (canonical UTC). */
  readonly now: string;
  readonly newId: (prefix: string) => string;
  readonly registry: AdapterRegistry;
  readonly policy: LedgerPolicy;
  readonly policyEvaluator: PolicyEvaluator;
  readonly integrityKey?: string;
  /** Two-phase persistence: durably records intent before external effects. */
  persistIntent(draft: KernelSnapshot): Promise<void>;
}

/** Run outcome paired with adapter output for direct or approved read-only queries. */
export interface IngestResult {
  readonly record: RunRecord;
  readonly output: Readonly<Record<string, unknown>> | null;
}

/** Raised when a durable snapshot write fails. */
export class StorageWriteError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = 'StorageWriteError';
  }
}

export function validatePrincipal(principal: unknown): Principal {
  if (!isPlainObject(principal)) {
    throw new Error('Principal must be a plain object');
  }
  const id = assertSafeId(principal.id as string, 'principal.id');
  if (typeof principal.role !== 'string' || !PRINCIPAL_ROLES.includes(principal.role as never)) {
    throw new Error(`Principal role "${String(principal.role)}" is not in ${PRINCIPAL_ROLES.join(', ')}`);
  }
  if (!Array.isArray(principal.scopes) || principal.scopes.length === 0) {
    throw new Error('Principal.scopes must be a non-empty array of scope grants');
  }
  const scopes = principal.scopes.map((s) => assertValidScopeGrant(s as string, 'principal.scope'));
  return { id, role: principal.role as Principal['role'], scopes };
}

/** True when a scope or wildcard grant covers a concrete scope: exact, '*', or whole-segment 'namespace:*'. */
export function scopeGrantCovers(grant: string, scope: string): boolean {
  if (grant === '*' || grant === scope) return true;
  if (grant.endsWith(':*')) {
    const namespace = grant.slice(0, -2);
    const prefix = grant.slice(0, -1); // includes trailing ':'
    return scope === namespace || scope.startsWith(prefix);
  }
  return false;
}

export function canAccessScope(principal: Principal, scope: string): boolean {
  return principal.scopes.some((granted) => scopeGrantCovers(granted, scope));
}

/** True when any scope grant carried by a delegation covers the concrete scope. */
export function delegationCoversScope(delegated: readonly string[], scope: string): boolean {
  return delegated.some((grant) => scopeGrantCovers(grant, scope));
}

export function result(
  scope: string,
  terminal: RunRecord['terminal'],
  code: string,
  summary: string,
  extra: Partial<
    Pick<
      RunRecord,
      'proposalId' | 'permitId' | 'delegationId' | 'entityRef' | 'beforeVersion' | 'afterVersion' | 'verification' | 'evidenceIds'
    >
  > & { readonly output?: Readonly<Record<string, unknown>> } = {},
): PartialRecord {
  return { scope, terminal, code, summary, ...extra };
}
