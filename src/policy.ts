import type { PolicyDecision, PolicyEvaluationContext, PolicyEvaluator } from './manifest.js';

/**
 * Default least-privilege policy:
 * - Read-only queries run directly.
 * - Actions declaring approval, irreversibility, high impact, or targeting a locked
 *   entity defer for explicit human confirmation.
 * - Low-impact reversible updates run directly with post-execution verification.
 */
export function defaultPolicyEvaluator(ctx: PolicyEvaluationContext): PolicyDecision {
  if (ctx.manifest.readOnly) {
    return { outcome: 'allow', code: 'READ_ONLY_ALLOW', reason: 'Read-only query proceeds directly' };
  }
  if (ctx.manifest.requiresApproval) {
    return {
      outcome: 'require_approval',
      code: 'MANIFEST_REQUIRES_APPROVAL',
      reason: 'Action manifest specifies explicit human confirmation',
    };
  }
  if (ctx.manifest.reversibility === 'irreversible') {
    return {
      outcome: 'require_approval',
      code: 'IRREVERSIBLE_ACTION',
      reason: 'Irreversible action requests explicit human confirmation',
    };
  }
  if (ctx.manifest.impact === 'high') {
    return {
      outcome: 'require_approval',
      code: 'HIGH_IMPACT_ACTION',
      reason: 'High-impact action requests explicit human confirmation',
    };
  }
  if (ctx.targetSnapshot?.data.locked === true) {
    return {
      outcome: 'require_approval',
      code: 'LOCKED_ENTITY',
      reason: 'Target entity is locked and requests explicit confirmation',
    };
  }
  return {
    outcome: 'allow',
    code: 'POLICY_ALLOW',
    reason: 'Low-impact reversible action proceeds directly',
  };
}

/**
 * Invokes a PolicyEvaluator safely (synchronous; invalid outcomes or errors resolve to deny)
 * and enforces the manifest's own confirmation requirement.
 */
export function evaluatePolicySafely(
  evaluator: PolicyEvaluator,
  ctx: PolicyEvaluationContext,
): PolicyDecision {
  let raw: unknown;
  try {
    raw = evaluator(ctx);
  } catch (err) {
    return {
      outcome: 'deny',
      code: 'POLICY_EVALUATOR_ERROR',
      reason: `Policy evaluation returned an error: ${err instanceof Error ? err.message : String(err)}`,
    };
  }

  if (raw !== null && (typeof raw === 'object' || typeof raw === 'function') && typeof (raw as { then?: unknown }).then === 'function') {
    return {
      outcome: 'deny',
      code: 'POLICY_INVALID_DECISION',
      reason: 'PolicyEvaluator must return a synchronous PolicyDecision',
    };
  }

  const decision = raw as Partial<PolicyDecision> | null | undefined;
  if (
    !decision ||
    typeof decision !== 'object' ||
    (decision.outcome !== 'allow' && decision.outcome !== 'require_approval' && decision.outcome !== 'deny') ||
    typeof decision.code !== 'string' ||
    !decision.code.trim() ||
    typeof decision.reason !== 'string'
  ) {
    return {
      outcome: 'deny',
      code: 'POLICY_INVALID_DECISION',
      reason: 'PolicyEvaluator returned an unsupported decision structure',
    };
  }

  if (
    decision.ttlMs !== undefined &&
    (typeof decision.ttlMs !== 'number' || !Number.isFinite(decision.ttlMs) || decision.ttlMs <= 0)
  ) {
    return {
      outcome: 'deny',
      code: 'POLICY_INVALID_TTL',
      reason: 'PolicyDecision.ttlMs must be a positive finite number',
    };
  }

  if (decision.outcome === 'allow') {
    const floor = defaultPolicyEvaluator(ctx);
    if (floor.outcome !== 'allow') {
      return floor;
    }
  }

  return {
    outcome: decision.outcome,
    code: decision.code,
    reason: decision.reason,
    ...(decision.ttlMs !== undefined ? { ttlMs: decision.ttlMs } : {}),
  };
}
