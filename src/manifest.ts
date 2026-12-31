import {
  IMPACT_LEVELS,
  PRINCIPAL_ROLES,
  RESERVED_OBJECT_KEYS,
  REVERSIBILITIES,
  assertSafeId,
  assertValidScope,
  cloneFrozen,
  isPlainObject,
  type ActionManifest,
  type EntityRef,
  type EntitySnapshot,
  type Principal,
} from './ir.js';
import { ArgValidationError, assertParamSpec, validateField } from './param-spec.js';

export { ArgValidationError } from './param-spec.js';

export interface ActionExecutionContext {
  readonly principal: Principal;
  readonly permitId: string | null;
  readonly proposalId: string | null;
  readonly manifestVersion: string;
  readonly targetSnapshot: EntitySnapshot | null;
  readonly now: string;
  /** Present when the principal acts under an owner delegation; adapters may use it to attribute the action. */
  readonly delegationId?: string;
  readonly verifyPermit?: () => boolean;
}

export interface ActionExecutionResult {
  readonly ok: boolean;
  readonly data?: Readonly<Record<string, unknown>>;
  readonly affectedRef?: EntityRef | null;
  readonly afterVersion?: number | null;
  readonly evidenceIds?: readonly string[];
  readonly errorCode?: string;
  readonly errorMessage?: string;
}

export interface CapabilityProvider {
  readonly adapterId: string;
  listManifests(): readonly ActionManifest[];
  readEntity(ref: EntityRef, principal: Principal): Promise<EntitySnapshot | null> | EntitySnapshot | null;
  execute(
    actionName: string,
    args: Readonly<Record<string, unknown>>,
    ctx: ActionExecutionContext,
  ): Promise<ActionExecutionResult> | ActionExecutionResult;
}

export interface PolicyEvaluationContext {
  readonly principal: Principal;
  readonly manifest: ActionManifest;
  readonly args: Readonly<Record<string, unknown>>;
  readonly targetSnapshot: EntitySnapshot | null;
  readonly now: string;
}

export interface PolicyDecision {
  readonly outcome: 'allow' | 'require_approval' | 'deny';
  readonly code: string;
  readonly reason: string;
  readonly ttlMs?: number;
}

export type PolicyEvaluator = (ctx: PolicyEvaluationContext) => PolicyDecision;

export class AdapterRegistry {
  private readonly providers = new Map<string, CapabilityProvider>();
  private readonly manifests = new Map<string, ActionManifest>();

  register(provider: CapabilityProvider): void {
    const adapterId = assertSafeId(provider.adapterId, 'adapterId');
    if (this.providers.has(adapterId)) {
      throw new Error(`Adapter already registered: ${adapterId}`);
    }
    const list = provider.listManifests();
    if (list.length === 0) {
      throw new Error(`Adapter "${adapterId}" declares at least one ActionManifest`);
    }
    const staged: Array<[string, ActionManifest]> = [];
    for (const raw of list) {
      if (raw.adapterId !== adapterId) {
        throw new Error(`Manifest adapterId "${raw.adapterId}" differs from adapter "${adapterId}"`);
      }
      const actionName = assertSafeId(raw.actionName, 'actionName');
      const key = `${adapterId}::${actionName}`;
      if (this.manifests.has(key) || staged.some(([k]) => k === key)) {
        throw new Error(`Duplicate manifest: ${key}`);
      }
      assertSafeId(raw.version, 'manifest.version');
      assertValidScope(raw.defaultScope, 'manifest.defaultScope');
      if (!Array.isArray(raw.allowedRoles) || raw.allowedRoles.length === 0) {
        throw new Error(`Manifest "${key}" declares at least one allowed role`);
      }
      for (const role of raw.allowedRoles) {
        if (!PRINCIPAL_ROLES.includes(role)) {
          throw new Error(`Manifest "${key}" declares unsupported role: ${String(role)}`);
        }
      }
      if (typeof raw.description !== 'string' || raw.description.trim().length === 0) {
        throw new Error(`Manifest "${key}" describes the action for planners and operators`);
      }
      if (typeof raw.readOnly !== 'boolean' || typeof raw.requiresApproval !== 'boolean' || typeof raw.idempotent !== 'boolean') {
        throw new Error(`Manifest "${key}" declares boolean readOnly, requiresApproval and idempotent flags`);
      }
      if (!REVERSIBILITIES.includes(raw.reversibility as never)) {
        throw new Error(`Manifest "${key}" declares a supported reversibility: ${REVERSIBILITIES.join(', ')}`);
      }
      if (!IMPACT_LEVELS.includes(raw.impact as never)) {
        throw new Error(`Manifest "${key}" declares a supported impact level: ${IMPACT_LEVELS.join(', ')}`);
      }
      if (!isPlainObject(raw.params)) {
        throw new Error(`Manifest "${key}" declares params as a plain object`);
      }
      for (const [paramKey, spec] of Object.entries(raw.params)) {
        assertParamSpec(spec, `Manifest "${key}" param "${paramKey}"`, true);
      }
      if (raw.readOnly && raw.requiresApproval) {
        throw new Error(`Read-only action "${key}" runs directly without approval gating`);
      }
      if (!raw.readOnly) {
        const mode = raw.targetEntity?.mode ?? 'existing';
        if (mode !== 'existing' && mode !== 'create') {
          throw new Error(`Mutating action "${key}" declares targetEntity.mode ('existing' or 'create')`);
        }
        if (mode === 'create' && raw.verifyMode !== 'present') {
          throw new Error(`Create action "${key}" declares verifyMode 'present' to verify the new entity`);
        }
        if (raw.verifyMode !== 'present' && raw.verifyMode !== 'absent') {
          throw new Error(`Mutating action "${key}" declares explicit verifyMode ('present' or 'absent')`);
        }
        if (!raw.targetEntity) {
          throw new Error(`Mutating action "${key}" declares targetEntity for ownership and version verification`);
        }
        assertSafeId(raw.targetEntity.entityType, 'targetEntity.entityType');
        assertSafeId(raw.targetEntity.idParam, 'targetEntity.idParam');
        const idSpec = raw.params[raw.targetEntity.idParam];
        if (!idSpec || idSpec.type !== 'string') {
          throw new Error(`Manifest "${key}" declares string param "${raw.targetEntity.idParam}" matching targetEntity.idParam`);
        }
      }
      for (const paramKey of Object.keys(raw.params)) {
        if (RESERVED_OBJECT_KEYS.has(paramKey)) {
          throw new Error(`Manifest "${key}" uses reserved object key as param: ${paramKey}`);
        }
      }
      staged.push([key, cloneFrozen(raw)]);
    }
    this.providers.set(adapterId, provider);
    for (const [k, m] of staged) {
      this.manifests.set(k, m);
    }
  }

  getManifest(adapterId: string, actionName: string): ActionManifest | null {
    return this.manifests.get(`${adapterId}::${actionName}`) ?? null;
  }

  getProvider(adapterId: string): CapabilityProvider | null {
    return this.providers.get(adapterId) ?? null;
  }

  listManifests(): readonly ActionManifest[] {
    return cloneFrozen([...this.manifests.values()]);
  }
}

export function validateAndCloneArgs(
  manifest: ActionManifest,
  rawArgs: unknown,
): Readonly<Record<string, unknown>> {
  if (!isPlainObject(rawArgs)) {
    throw new ArgValidationError('INVALID_ARGS', 'Action args must be a plain JSON object');
  }
  const declaredKeys = new Set(Object.keys(manifest.params));
  const clean: Record<string, unknown> = {};

  for (const key of Object.keys(rawArgs)) {
    if (RESERVED_OBJECT_KEYS.has(key)) {
      throw new ArgValidationError('RESERVED_ARG_KEY', `Reserved argument key is not accepted: ${key}`);
    }
    if (!declaredKeys.has(key)) {
      throw new ArgValidationError('UNEXPECTED_ARG', `Undeclared argument "${key}" for ${manifest.adapterId}.${manifest.actionName}`);
    }
    const spec = manifest.params[key];
    if (!spec) continue;
    clean[key] = validateField(key, spec, rawArgs[key]);
  }

  for (const key of declaredKeys) {
    if (!Object.hasOwn(clean, key) && manifest.params[key]?.optional !== true) {
      throw new ArgValidationError('MISSING_ARG', `Missing required argument "${key}" for ${manifest.adapterId}.${manifest.actionName}`);
    }
  }

  return cloneFrozen(clean);
}

export function extractTargetRef(
  manifest: ActionManifest,
  args: Readonly<Record<string, unknown>>,
): EntityRef | null {
  if (!manifest.targetEntity) return null;
  const rawId = args[manifest.targetEntity.idParam];
  if (typeof rawId !== 'string') {
    throw new ArgValidationError(
      'INVALID_TARGET_ID',
      `Target identifier "${manifest.targetEntity.idParam}" must be a string`,
    );
  }
  return cloneFrozen({
    adapterId: manifest.adapterId,
    entityType: manifest.targetEntity.entityType,
    entityId: assertSafeId(rawId, manifest.targetEntity.idParam),
  });
}

export type { ActionManifest } from './ir.js';
