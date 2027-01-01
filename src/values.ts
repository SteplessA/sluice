import { sha256Hex } from './sha256.js';
import type { EntityRef, EntitySnapshot } from './ir.js';

// Every Object.prototype member name is reserved so plain-object lookups only ever read own properties;
// 'prototype' stays reserved alongside them because it is commonly probed in prototype-pollution inputs.
export const RESERVED_OBJECT_KEYS: ReadonlySet<string> = new Set([...Object.getOwnPropertyNames(Object.prototype), 'prototype']);

// '::' separates composite keys and ':' never ends an identifier, so composite keys split back unambiguously;
// single colons inside an identifier stay valid for keys such as "env:<adapter>:<type>:v1:<digest>:quiet".
const SAFE_ID_PATTERN = /^(?!.*::)(?!.*:$)[A-Za-z0-9][A-Za-z0-9._:@/-]{0,127}$/;
const ISO_UTC_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
const SCOPE_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}(?::[A-Za-z0-9][A-Za-z0-9._-]{0,63})*$/;
const SCOPE_GRANT_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}(?::[A-Za-z0-9][A-Za-z0-9._-]{0,63})*:\*$/;

export function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return false;
  }
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

export function assertSafeId(value: string, label: string): string {
  if (typeof value !== 'string' || !SAFE_ID_PATTERN.test(value) || RESERVED_OBJECT_KEYS.has(value)) {
    throw new Error(`Expected safe identifier for ${label}: "${String(value)}"`);
  }
  return value;
}

export function assertIsoTimestamp(value: string, label: string): string {
  if (typeof value !== 'string' || !ISO_UTC_PATTERN.test(value)) {
    throw new Error(`Expected canonical UTC ISO timestamp for ${label}: "${String(value)}"`);
  }
  const parsed = Date.parse(value);
  if (!Number.isFinite(parsed) || new Date(parsed).toISOString() !== value) {
    throw new Error(`Expected valid UTC timestamp for ${label}: "${String(value)}"`);
  }
  return value;
}

export function assertValidScope(value: string, label: string): string {
  if (typeof value !== 'string' || !SCOPE_PATTERN.test(value)) {
    throw new Error(`Expected structured scope identifier for ${label}: "${String(value)}"`);
  }
  return value;
}

export function assertValidScopeGrant(value: string, label: string): string {
  if (value === '*') return value;
  if (typeof value !== 'string' || (!SCOPE_PATTERN.test(value) && !SCOPE_GRANT_PATTERN.test(value))) {
    throw new Error(`Expected valid scope grant for ${label}: "${String(value)}"`);
  }
  return value;
}

/** Clones strictly acyclic plain JSON data, ensuring deep immutability without mutable built-in slots. */
export function clonePlainJson<T>(value: T, ancestors = new Set<unknown>()): T {
  if (value === null) return null as T;
  const t = typeof value;
  if (t === 'boolean' || t === 'string') return value;
  if (t === 'number') {
    if (!Number.isFinite(value as number)) {
      throw new TypeError(`Expected finite number, received ${String(value)}`);
    }
    return value;
  }
  if (t !== 'object') {
    throw new TypeError(`Expected plain JSON value, received ${t}`);
  }
  if (ancestors.has(value)) {
    throw new TypeError('Circular reference detected in plain JSON data');
  }
  ancestors.add(value);
  try {
    if (Array.isArray(value)) {
      return value.map((item) => clonePlainJson(item, ancestors)) as unknown as T;
    }
    if (!isPlainObject(value)) {
      throw new TypeError(`Expected plain object, received ${Object.prototype.toString.call(value)}`);
    }
    const out: Record<string, unknown> = {};
    for (const key of Reflect.ownKeys(value)) {
      if (typeof key !== 'string') {
        throw new TypeError('Plain JSON objects use string keys only');
      }
      if (RESERVED_OBJECT_KEYS.has(key)) {
        throw new TypeError(`Reserved object key is not accepted: ${key}`);
      }
      const entry = (value as Record<string, unknown>)[key];
      if (entry !== undefined) {
        out[key] = clonePlainJson(entry, ancestors);
      }
    }
    return out as T;
  } finally {
    ancestors.delete(value);
  }
}

/**
 * Detaches caller-owned event input into fresh plain JSON data. Reserved keys are
 * preserved as own data properties so downstream validation can report them cleanly.
 */
export function cloneDetached<T>(value: T, ancestors = new Set<unknown>()): T {
  if (value === null) return null as T;
  const t = typeof value;
  if (t === 'boolean' || t === 'string') return value;
  if (t === 'number') {
    if (!Number.isFinite(value as number)) {
      throw new TypeError(`Expected finite number, received ${String(value)}`);
    }
    return value;
  }
  if (t !== 'object') {
    throw new TypeError(`Expected plain JSON value, received ${t}`);
  }
  if (ancestors.has(value)) {
    throw new TypeError('Circular reference detected in event input');
  }
  ancestors.add(value);
  try {
    if (Array.isArray(value)) {
      return value.map((item) => cloneDetached(item, ancestors)) as unknown as T;
    }
    if (!isPlainObject(value)) {
      throw new TypeError(`Expected plain object, received ${Object.prototype.toString.call(value)}`);
    }
    const out: Record<string, unknown> = {};
    for (const key of Reflect.ownKeys(value)) {
      if (typeof key !== 'string') {
        throw new TypeError('Plain JSON objects use string keys only');
      }
      const entry = (value as Record<string, unknown>)[key];
      if (entry !== undefined) {
        Object.defineProperty(out, key, {
          value: cloneDetached(entry, ancestors),
          enumerable: true,
          writable: true,
          configurable: true,
        });
      }
    }
    return out as T;
  } finally {
    ancestors.delete(value);
  }
}

export function canonicalJson(value: unknown, seen = new Set<unknown>()): string {
  if (value === null) return 'null';
  const t = typeof value;
  if (t === 'boolean') return value ? 'true' : 'false';
  if (t === 'number') {
    if (!Number.isFinite(value as number)) {
      throw new Error(`Expected finite number in canonicalJson: ${String(value)}`);
    }
    return JSON.stringify(value);
  }
  if (t === 'string') return JSON.stringify(value);
  if (t !== 'object') {
    throw new Error(`Unsupported value type in canonicalJson: ${t}`);
  }
  if (seen.has(value)) {
    throw new Error('Circular reference in canonicalJson');
  }
  seen.add(value);
  try {
    if (Array.isArray(value)) {
      return `[${value.map((item) => canonicalJson(item, seen)).join(',')}]`;
    }
    if (!isPlainObject(value)) {
      throw new Error('Expected plain object in canonicalJson');
    }
    const keys = Object.keys(value)
      .filter((k) => value[k] !== undefined)
      .sort();
    const parts: string[] = [];
    for (const k of keys) {
      if (RESERVED_OBJECT_KEYS.has(k)) {
        throw new Error(`Reserved object key in canonicalJson: ${k}`);
      }
      parts.push(`${JSON.stringify(k)}:${canonicalJson(value[k], seen)}`);
    }
    return `{${parts.join(',')}}`;
  } finally {
    seen.delete(value);
  }
}

export function sha256Canonical(value: unknown): string {
  return sha256Hex(canonicalJson(value));
}

export function deepFreeze<T>(value: T, visited = new WeakSet<object>()): Readonly<T> {
  if (value === null || typeof value !== 'object') return value;
  if (visited.has(value)) return value;
  visited.add(value);
  if (Array.isArray(value)) {
    for (const item of value) deepFreeze(item, visited);
  } else {
    for (const key of Reflect.ownKeys(value)) {
      deepFreeze((value as Record<PropertyKey, unknown>)[key], visited);
    }
  }
  return Object.freeze(value);
}

export function cloneFrozen<T>(value: T): Readonly<T> {
  return deepFreeze(clonePlainJson(value));
}

export function entityMapKey(ref: EntityRef): string {
  return `${assertSafeId(ref.adapterId, 'adapterId')}::${assertSafeId(ref.entityType, 'entityType')}::${assertSafeId(ref.entityId, 'entityId')}`;
}

export function epochMapKey(principalId: string, scope: string): string {
  return `${assertSafeId(principalId, 'principalId')}::${assertValidScope(scope, 'scope')}`;
}

/** Deep, mutable copy of validated plain-JSON state (e.g. a kernel snapshot or draft). */
export function cloneSnapshot<T>(value: T): T {
  return clonePlainJson(value);
}

export function validateEntityRef(raw: unknown, label = 'EntityRef'): EntityRef {
  if (!isPlainObject(raw)) {
    throw new Error(`${label} must be a plain object`);
  }
  return cloneFrozen({
    adapterId: assertSafeId(raw.adapterId as string, `${label}.adapterId`),
    entityType: assertSafeId(raw.entityType as string, `${label}.entityType`),
    entityId: assertSafeId(raw.entityId as string, `${label}.entityId`),
  });
}

export function sameEntityRef(a: EntityRef | null, b: EntityRef | null): boolean {
  if (a === null || b === null) return a === b;
  return a.adapterId === b.adapterId && a.entityType === b.entityType && a.entityId === b.entityId;
}

export function validateEntitySnapshot(raw: unknown, label = 'EntitySnapshot'): EntitySnapshot {
  if (!isPlainObject(raw)) {
    throw new Error(`${label} must be a plain object`);
  }
  if (!isPlainObject(raw.ref)) {
    throw new Error(`${label}.ref must be a plain object`);
  }
  const ref: EntityRef = {
    adapterId: assertSafeId(raw.ref.adapterId as string, `${label}.ref.adapterId`),
    entityType: assertSafeId(raw.ref.entityType as string, `${label}.ref.entityType`),
    entityId: assertSafeId(raw.ref.entityId as string, `${label}.ref.entityId`),
  };
  if (typeof raw.version !== 'number' || !Number.isInteger(raw.version) || raw.version < 0) {
    throw new Error(`${label}.version must be a non-negative integer`);
  }
  const ownerId = assertSafeId(raw.ownerId as string, `${label}.ownerId`);
  const scope = assertValidScope(raw.scope as string, `${label}.scope`);
  const observedAt = assertIsoTimestamp(raw.observedAt as string, `${label}.observedAt`);
  if (!isPlainObject(raw.data)) {
    throw new Error(`${label}.data must be a plain object`);
  }
  const data = clonePlainJson(raw.data) as Record<string, unknown>;
  return cloneFrozen({ ref, version: raw.version, ownerId, scope, data, observedAt });
}
