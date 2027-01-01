import { RESERVED_OBJECT_KEYS, isPlainObject, type ParamFieldSpec } from './ir.js';

/** Raised when action arguments fail manifest validation; the code becomes the BLOCKED run code. */
export class ArgValidationError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = 'ArgValidationError';
    this.code = code;
  }
}

const MAX_ARRAY_ITEMS = 64;
const MAX_OBJECT_PROPERTIES = 32;

/** Validates a manifest parameter declaration, bounding composite depth and size. */
export function assertParamSpec(spec: unknown, label: string, allowComposite: boolean): asserts spec is ParamFieldSpec {
  if (!isPlainObject(spec)) {
    throw new Error(`${label} declaration is malformed`);
  }
  if (spec.optional !== undefined && typeof spec.optional !== 'boolean') {
    throw new Error(`${label} declares optional as a boolean`);
  }
  switch (spec.type) {
    case 'string':
      checkStringBounds(spec, label);
      return;
    case 'integer':
    case 'number':
      checkNumberBounds(spec, label);
      return;
    case 'boolean':
      return;
    case 'array': {
      if (!allowComposite) throw new Error(`${label} declares a scalar item schema`);
      if (!Number.isInteger(spec.maxItems) || (spec.maxItems as number) < 0 || (spec.maxItems as number) > MAX_ARRAY_ITEMS) {
        throw new Error(`${label} declares maxItems in 0..${MAX_ARRAY_ITEMS}`);
      }
      assertParamSpec(spec.items, `${label}.items`, false);
      return;
    }
    case 'object': {
      if (!allowComposite) throw new Error(`${label} declares a scalar field schema`);
      if (
        !Number.isInteger(spec.maxProperties) ||
        (spec.maxProperties as number) < 0 ||
        (spec.maxProperties as number) > MAX_OBJECT_PROPERTIES
      ) {
        throw new Error(`${label} declares maxProperties in 0..${MAX_OBJECT_PROPERTIES}`);
      }
      if (!isPlainObject(spec.fields)) {
        throw new Error(`${label} declares fields as a plain object`);
      }
      for (const [fieldKey, fieldSpec] of Object.entries(spec.fields)) {
        if (RESERVED_OBJECT_KEYS.has(fieldKey)) {
          throw new Error(`${label}.fields uses reserved object key: ${fieldKey}`);
        }
        assertParamSpec(fieldSpec, `${label}.fields.${fieldKey}`, false);
      }
      return;
    }
    default:
      throw new Error(`${label} declaration is malformed`);
  }
}

function checkStringBounds(spec: Record<string, unknown>, label: string): void {
  if (spec.minLength !== undefined && (!Number.isInteger(spec.minLength) || (spec.minLength as number) < 0)) {
    throw new Error(`${label} declares a non-negative integer minLength`);
  }
  if (spec.maxLength !== undefined && (!Number.isInteger(spec.maxLength) || (spec.maxLength as number) < 0)) {
    throw new Error(`${label} declares a non-negative integer maxLength`);
  }
  if (
    spec.minLength !== undefined &&
    spec.maxLength !== undefined &&
    (spec.minLength as number) > (spec.maxLength as number)
  ) {
    throw new Error(`${label} declares minLength at or below maxLength`);
  }
  if (spec.enum !== undefined) {
    if (!Array.isArray(spec.enum) || spec.enum.length === 0 || !spec.enum.every((v) => typeof v === 'string')) {
      throw new Error(`${label} declares enum as a non-empty string array`);
    }
  }
}

function checkNumberBounds(spec: Record<string, unknown>, label: string): void {
  if (spec.min !== undefined && (typeof spec.min !== 'number' || !Number.isFinite(spec.min))) {
    throw new Error(`${label} declares a finite numeric min`);
  }
  if (spec.max !== undefined && (typeof spec.max !== 'number' || !Number.isFinite(spec.max))) {
    throw new Error(`${label} declares a finite numeric max`);
  }
  if (spec.min !== undefined && spec.max !== undefined && (spec.min as number) > (spec.max as number)) {
    throw new Error(`${label} declares min at or below max`);
  }
}

function validateScalar(name: string, spec: Extract<ParamFieldSpec, { readonly type: 'string' | 'integer' | 'number' | 'boolean' }>, val: unknown): unknown {
  switch (spec.type) {
    case 'string': {
      if (typeof val !== 'string') {
        throw new ArgValidationError('INVALID_ARG_TYPE', `Argument "${name}" must be a string`);
      }
      if (spec.minLength !== undefined && val.length < spec.minLength) {
        throw new ArgValidationError('ARG_OUT_OF_RANGE', `Argument "${name}" length < ${spec.minLength}`);
      }
      if (spec.maxLength !== undefined && val.length > spec.maxLength) {
        throw new ArgValidationError('ARG_OUT_OF_RANGE', `Argument "${name}" length > ${spec.maxLength}`);
      }
      if (spec.enum && !spec.enum.includes(val)) {
        throw new ArgValidationError('ARG_NOT_IN_ENUM', `Argument "${name}" accepts: ${spec.enum.join(', ')}`);
      }
      return val;
    }
    case 'integer': {
      if (typeof val !== 'number' || !Number.isInteger(val)) {
        throw new ArgValidationError('INVALID_ARG_TYPE', `Argument "${name}" must be an integer`);
      }
      if (spec.min !== undefined && val < spec.min) {
        throw new ArgValidationError('ARG_OUT_OF_RANGE', `Argument "${name}" < ${spec.min}`);
      }
      if (spec.max !== undefined && val > spec.max) {
        throw new ArgValidationError('ARG_OUT_OF_RANGE', `Argument "${name}" > ${spec.max}`);
      }
      return val;
    }
    case 'number': {
      if (typeof val !== 'number' || !Number.isFinite(val)) {
        throw new ArgValidationError('INVALID_ARG_TYPE', `Argument "${name}" must be a finite number`);
      }
      if (spec.min !== undefined && val < spec.min) {
        throw new ArgValidationError('ARG_OUT_OF_RANGE', `Argument "${name}" < ${spec.min}`);
      }
      if (spec.max !== undefined && val > spec.max) {
        throw new ArgValidationError('ARG_OUT_OF_RANGE', `Argument "${name}" > ${spec.max}`);
      }
      return val;
    }
    case 'boolean': {
      if (typeof val !== 'boolean') {
        throw new ArgValidationError('INVALID_ARG_TYPE', `Argument "${name}" must be a boolean`);
      }
      return val;
    }
  }
}

/** Validates one argument value against its declaration, including bounded arrays and shallow objects. */
export function validateField(name: string, spec: ParamFieldSpec, val: unknown): unknown {
  if (spec.type === 'array') {
    if (!Array.isArray(val)) {
      throw new ArgValidationError('INVALID_ARG_TYPE', `Argument "${name}" must be an array`);
    }
    if (val.length > spec.maxItems) {
      throw new ArgValidationError('ARG_OUT_OF_RANGE', `Argument "${name}" has more than ${spec.maxItems} items`);
    }
    return val.map((item, idx) => validateScalar(`${name}[${idx}]`, spec.items, item));
  }
  if (spec.type === 'object') {
    if (!isPlainObject(val)) {
      throw new ArgValidationError('INVALID_ARG_TYPE', `Argument "${name}" must be a plain object`);
    }
    const keys = Object.keys(val);
    if (keys.length > spec.maxProperties) {
      throw new ArgValidationError('ARG_OUT_OF_RANGE', `Argument "${name}" has more than ${spec.maxProperties} properties`);
    }
    const clean: Record<string, unknown> = {};
    for (const key of keys) {
      if (RESERVED_OBJECT_KEYS.has(key)) {
        throw new ArgValidationError('RESERVED_ARG_KEY', `Reserved object key is not accepted: ${key}`);
      }
      const fieldSpec = Object.hasOwn(spec.fields, key) ? spec.fields[key] : undefined;
      if (!fieldSpec) {
        throw new ArgValidationError('UNEXPECTED_ARG', `Undeclared field "${key}" in argument "${name}"`);
      }
      if (val[key] !== undefined) {
        clean[key] = validateScalar(`${name}.${key}`, fieldSpec, val[key]);
      } else if (fieldSpec.optional !== true) {
        throw new ArgValidationError('MISSING_ARG', `Missing required field "${key}" in argument "${name}"`);
      }
    }
    for (const [key, fieldSpec] of Object.entries(spec.fields)) {
      if (!Object.hasOwn(clean, key) && fieldSpec.optional !== true) {
        throw new ArgValidationError('MISSING_ARG', `Missing required field "${key}" in argument "${name}"`);
      }
    }
    return clean;
  }
  return validateScalar(name, spec, val);
}
