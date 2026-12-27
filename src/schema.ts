import { Infer } from "./infer.js";
import {
  FieldType,
  Schema,
  SchemaOptions,
  StrictValidationLimits,
  SchemaShape,
  PIIEnforcement,
  SchemaValidationContext,
  SchemaUpgradeResult,
  SchemaUpgradeSpec,
  SCHEMA_IDENTITY_POLICIES,
  SCHEMA_UNKNOWN_FIELDS_POLICIES,
  SerializeOptions,
} from "./types.js";
import type {
  FieldValidatorResult,
  ValidationIssue,
  ValidationIssueInput,
} from "./validation.types.js";
import { field } from "./field.js";
import { PIIAction, PIIClassification, PIILogHandling } from "./pii.js";
import {
  enforcePIIField,
  prepareForStorage as piiPrepareForStorage,
  prepareForRead as piiPrepareForRead,
  sanitizeForLog as piiSanitizeForLog,
  getPiiAudit as piiGetPiiAudit,
  scrubPiiForDelete as piiScrubPiiForDelete,
} from "./pii.js";
import { FieldBuilder } from "./field.builder.js";
import { validateSemVer } from "./validation/version.SEMVER2.0.0.js";

const globalSchemaRegistry = new Map<string, Schema<any>>();

function deepClone<T>(value: T): T {
  const seen = new WeakMap();
  const cloneAny = (val: any): any => {
    if (val === null || typeof val !== "object") return val;
    if (seen.has(val)) throw new TypeError("Cannot clone circular structures");
    if (val instanceof Date) return new Date(val.getTime());
    if (Array.isArray(val)) {
      const arr: any[] = [];
      seen.set(val, arr);
      val.forEach((item) => arr.push(cloneAny(item)));
      return arr;
    }
    const out: any = {};
    seen.set(val, out);
    for (const [k, v] of Object.entries(val)) out[k] = cloneAny(v);
    return out;
  };
  return cloneAny(value);
}

function shouldIncludeField(def: any, options: SerializeOptions): boolean {
  return options.includeInternal === true || (def?._exposure ?? "public") !== "internal";
}

function serializeFieldValue(
  def: any,
  value: any,
  options: SerializeOptions
): any {
  if (value === undefined) {
    return undefined;
  }

  if (value === null) {
    return null;
  }

  switch (def?.type) {
    case "string":
    case "number":
    case "boolean":
      return deepClone(value);
    case "ref": {
      if (typeof value !== "object" || value === null || Array.isArray(value)) {
        return deepClone(value);
      }

      const shape = getShape(def);
      if (!shape || Object.keys(shape).length === 0) {
        return deepClone(value);
      }

      const serializedRef: Record<string, any> = {};
      if (typeof value.type === "string") {
        serializedRef.type = value.type;
      }
      if (typeof value.id === "string") {
        serializedRef.id = value.id;
      }

      for (const [childKey, childDef] of Object.entries(shape)) {
        if (!shouldIncludeField(childDef, options)) {
          continue;
        }
        if (!Object.prototype.hasOwnProperty.call(value, childKey)) {
          continue;
        }

        const serializedChild = serializeFieldValue(
          childDef,
          value[childKey],
          options
        );
        if (serializedChild !== undefined) {
          serializedRef[childKey] = serializedChild;
        }
      }

      return serializedRef;
    }
    case "object": {
      if (typeof value !== "object" || value === null || Array.isArray(value)) {
        return deepClone(value);
      }

      const shape = getShape(def);
      if (!shape || Object.keys(shape).length === 0) {
        return deepClone(value);
      }

      const serializedObject: Record<string, any> = {};
      for (const [childKey, childDef] of Object.entries(shape)) {
        if (!shouldIncludeField(childDef, options)) {
          continue;
        }
        if (!Object.prototype.hasOwnProperty.call(value, childKey)) {
          continue;
        }

        const serializedChild = serializeFieldValue(
          childDef,
          value[childKey],
          options
        );
        if (serializedChild !== undefined) {
          serializedObject[childKey] = serializedChild;
        }
      }

      return serializedObject;
    }
    case "array": {
      if (!Array.isArray(value)) {
        return deepClone(value);
      }

      if (!def.itemType) {
        return deepClone(value);
      }

      return value.map((item) => serializeFieldValue(def.itemType, item, options));
    }
    default:
      return deepClone(value);
  }
}

function cmpSemver(a: string, b: string): number {
  const pa = a.split(".").map((n) => parseInt(n, 10));
  const pb = b.split(".").map((n) => parseInt(n, 10));
  for (let i = 0; i < 3; i++) {
    const ai = pa[i] ?? 0;
    const bi = pb[i] ?? 0;
    if (ai > bi) return 1;
    if (ai < bi) return -1;
  }
  return 0;
}

// ──────────────────────────────────────────────────────────────────────────────
// Helper: apply schema upgrade using SchemaUpgradeSpec (function or cascading steps)
// ──────────────────────────────────────────────────────────────────────────────
function applySchemaUpgrade(
  spec: SchemaUpgradeSpec,
  input: Record<string, any>,
  ctx: {
    from: string;
    to: string;
    entityType: string;
    describe: () => { entityType: string; version: string; shape: Record<string, any> };
    log?: (msg: string) => void;
  }
): SchemaUpgradeResult {
  // Single universal upgrader
  if (typeof spec === "function") {
    return spec(input, ctx);
  }

  // Cascading steps: sort by target version, then apply those between from..to
  const steps = [...spec].sort((s1, s2) => cmpSemver(s1.to, s2.to));
  let working: Record<string, any> = { ...input };
  let fromVersion = ctx.from;

  for (const step of steps) {
    // Apply step if it advances beyond current `from` and does not exceed target `to`
    if (cmpSemver(fromVersion, step.to) < 0 && cmpSemver(step.to, ctx.to) <= 0) {
      ctx.log?.(`Upgrading entity from v${fromVersion} → v${step.to}`);
      const res = step.run(working, { ...ctx, from: fromVersion, to: step.to });
      if (!res || res.ok !== true || !res.value) {
        return {
          ok: false,
          errors: res?.errors?.length
            ? res.errors
            : [`Failed to upgrade entity from v${fromVersion} to v${step.to}`],
        };
      }
      working = res.value;
      fromVersion = step.to;
    }
  }

  // If no steps applied or we stopped before ctx.to, the caller will normalize type/version.
  return { ok: true, value: working };
}

function validateEnum(
  parentKey: string,
  value: any,
  enumValues?: Array<string | number>
): string | undefined {
  if (!enumValues) return;

  const values = Array.isArray(enumValues)
    ? enumValues
    : Array.from(enumValues);

  if (Array.isArray(value)) {
    const invalid = value.filter((v) => !values.includes(v));
    if (invalid.length > 0) {
      return `Field ${parentKey} must contain only: ${values.join(", ")}`;
    }
  } else {
    if (!values.includes(value)) {
      return `Field ${parentKey} must be one of: ${values.join(", ")}`;
    }
  }
}

// Helper: some builders may store enum/optional/validator under different keys
// schema.ts
function getEnumValues(def: any): Array<string | number> | undefined {
  const src = Array.isArray(def?.enum)
    ? def.enum
    : Array.isArray(def?.enumValues)
    ? def.enumValues
    : Array.isArray(def?._enum)
    ? def._enum
    : Array.isArray(def?._enumValues)
    ? def._enumValues
    : def?._enumSet instanceof Set
    ? Array.from(def._enumSet)
    : undefined;

  if (!src) return undefined;
  const ok = src.every(
    (v: unknown) => typeof v === "string" || typeof v === "number"
  );
  return ok ? (src as Array<string | number>) : undefined;
}

// Apply default value when provided and input is nullish
function applyDefault(
  def: any,
  current: any
): { value: any; applied: boolean } {
  if (
    (current === undefined || current === null) &&
    typeof def?.getDefault === "function"
  ) {
    const next = def.getDefault();
    if (next !== undefined) {
      return { value: next, applied: true };
    }
  }
  return { value: current, applied: false };
}

function isOptional(def: any): boolean {
  return def?.isRequired === false;
}

function getValidator(def: any): ((v: any) => FieldValidatorResult) | undefined {
  return def?._validator ?? undefined;
}

function getShape(def: any): Record<string, any> | undefined {
  return def?._shape ?? def?.shape ?? undefined;
}

const MAX_STRICT_VALIDATION_NODES = 10_000;
const MAX_STRICT_VALIDATION_DEPTH = 256;
const MAX_STRICT_VALIDATION_OBJECTS = MAX_STRICT_VALIDATION_NODES;

function copyStrictValidationLimits(raw: unknown): StrictValidationLimits {
  if (raw === undefined) {
    return Object.freeze({ maxNodes: MAX_STRICT_VALIDATION_NODES, maxDepth: MAX_STRICT_VALIDATION_DEPTH });
  }
  try {
    if (raw === null || typeof raw !== "object" || Array.isArray(raw)
      || ![Object.prototype, null].includes(Object.getPrototypeOf(raw))) {
      throw new TypeError();
    }
    const keys = Reflect.ownKeys(raw);
    if (keys.length !== 2 || !keys.includes("maxNodes") || !keys.includes("maxDepth")) throw new TypeError();
    const nodes = Object.getOwnPropertyDescriptor(raw, "maxNodes");
    const depth = Object.getOwnPropertyDescriptor(raw, "maxDepth");
    if (!nodes || !depth || !nodes.enumerable || !depth.enumerable
      || !("value" in nodes) || !("value" in depth)
      || !Number.isSafeInteger(nodes.value) || nodes.value <= 0 || nodes.value > 1000000
      || !Number.isSafeInteger(depth.value) || depth.value <= 0 || depth.value > 256) throw new TypeError();
    return Object.freeze({ maxNodes: nodes.value as number, maxDepth: depth.value as number });
  } catch {
    throw new TypeError("invalid-strict-validation-limits");
  }
}

type StrictInputSnapshot =
  | { valid: true; value: Record<string, any> }
  | { valid: false };

function snapshotStrictInput(input: object, limits: StrictValidationLimits): StrictInputSnapshot {
  const snapshot: Record<string, any> = Array.isArray(input) ? [] : {};
  const pending: Array<{
    source: object;
    target: Record<string, any>;
    depth: number;
  }> = [{ source: input, target: snapshot, depth: 0 }];
  const seen = new WeakSet<object>();
  let visitedNodes = 1;

  try {
    while (pending.length > 0) {
      const current = pending.pop();
      if (!current) {
        continue;
      }
      if (
        visitedNodes > limits.maxNodes ||
        current.depth > limits.maxDepth
      ) {
        return { valid: false };
      }
      if (seen.has(current.source)) {
        return { valid: false };
      }
      seen.add(current.source);

      const isArray = Array.isArray(current.source);
      const prototype = Object.getPrototypeOf(current.source);
      if (
        (isArray && prototype !== Array.prototype) ||
        (!isArray && prototype !== Object.prototype && prototype !== null)
      ) {
        return { valid: false };
      }

      const ownKeys = Reflect.ownKeys(current.source);
      if (visitedNodes + ownKeys.length > limits.maxNodes) {
        return { valid: false };
      }

      const descriptors = new Map<PropertyKey, PropertyDescriptor>();
      for (const key of ownKeys) {
        const descriptor = Object.getOwnPropertyDescriptor(
          current.source,
          key,
        );
        if (descriptor === undefined) {
          return { valid: false };
        }
        descriptors.set(key, descriptor);
      }
      if (isArray) {
        const lengthDescriptor = descriptors.get("length");
        if (
          lengthDescriptor === undefined ||
          !("value" in lengthDescriptor) ||
          !Number.isSafeInteger(lengthDescriptor.value) ||
          lengthDescriptor.value < 0 ||
          lengthDescriptor.value > limits.maxNodes
        ) {
          return { valid: false };
        }

        let elementCount = 0;
        for (const key of ownKeys) {
          if (key === "length") {
            continue;
          }
          if (typeof key !== "string" || !/^(?:0|[1-9]\d*)$/.test(key)) {
            return { valid: false };
          }
          const descriptor = descriptors.get(key);
          if (
            descriptor === undefined ||
            descriptor.enumerable !== true ||
            Number(key) >= lengthDescriptor.value
          ) {
            return { valid: false };
          }
          elementCount += 1;
        }
        if (elementCount !== lengthDescriptor.value) {
          return { valid: false };
        }
      }
      visitedNodes += ownKeys.length;
      const keys = ownKeys.filter(
        (key) => descriptors.get(key)?.enumerable,
      );
      for (const key of keys) {
        if (typeof key !== "string") {
          return { valid: false };
        }
        if (isArray && !/^(?:0|[1-9]\d*)$/.test(key)) {
          return { valid: false };
        }
        const descriptor = descriptors.get(key);
        if (
          descriptor === undefined ||
          !("value" in descriptor) ||
          descriptor.get !== undefined ||
          descriptor.set !== undefined
        ) {
          return { valid: false };
        }

        const child = descriptor.value;
        if (typeof child === "function") {
          return { valid: false };
        }
        if (typeof child === "object" && child !== null) {
          const childSnapshot: Record<string, any> = Array.isArray(child)
            ? []
            : {};
          Object.defineProperty(current.target, key, {
            value: childSnapshot,
            enumerable: true,
            configurable: true,
            writable: true,
          });
          pending.push({
            source: child,
            target: childSnapshot,
            depth: current.depth + 1,
          });
          continue;
        }
        Object.defineProperty(current.target, key, {
          value: child,
          enumerable: true,
          configurable: true,
          writable: true,
        });
      }
    }
  } catch {
    return { valid: false };
  }

  return { valid: true, value: snapshot };
}

interface UnknownFieldScanState {
  remainingObjects: number;
  limitExceeded: boolean;
}

function strictReferenceShape(def: any): Record<string, any> {
  return {
    type: { type: "string" },
    id: { type: "string" },
    ...(getShape(def) ?? {}),
  };
}

function unknownFieldLocations(
  value: unknown,
  shape: Record<string, any>,
  location = "root",
  state: UnknownFieldScanState = {
    remainingObjects: MAX_STRICT_VALIDATION_OBJECTS,
    limitExceeded: false,
  },
): string[] {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return [];
  }
  if (state.remainingObjects <= 0) {
    state.limitExceeded = true;
    return [];
  }
  state.remainingObjects -= 1;

  const record = value as Record<string, unknown>;
  const knownKeys = new Set(Object.keys(shape));
  const locations = new Set<string>();

  if (Object.keys(record).some((key) => !knownKeys.has(key))) {
    locations.add(location);
  }

  for (const [key, def] of Object.entries(shape)) {
    const child = record[key];
    if (child === undefined || child === null) {
      continue;
    }

    const childLocation = location === "root" ? key : `${location}.${key}`;
    const childShape = getShape(def);
    if ((def as any)?.type === "object" && childShape) {
      for (const nestedLocation of unknownFieldLocations(
        child,
        childShape,
        childLocation,
        state,
      )) {
        locations.add(nestedLocation);
      }
      continue;
    }

    const itemType = (def as any)?.itemType;
    if (
      (def as any)?.type === "array" &&
      (itemType?.type === "object" || itemType?.type === "ref") &&
      Array.isArray(child)
    ) {
      const itemShape =
        itemType.type === "ref"
          ? strictReferenceShape(itemType)
          : getShape(itemType);
      if (!itemShape) {
        continue;
      }
      for (const [index, item] of child.entries()) {
        if (state.limitExceeded) {
          break;
        }
        for (const nestedLocation of unknownFieldLocations(
          item,
          itemShape,
          `${childLocation}[${index}]`,
          state,
        )) {
          locations.add(nestedLocation);
        }
      }
      continue;
    }

    if ((def as any)?.type === "ref") {
      for (const nestedLocation of unknownFieldLocations(
        child,
        strictReferenceShape(def),
        childLocation,
        state,
      )) {
        locations.add(nestedLocation);
      }
    }
  }

  return [...locations];
}

function normalizeValidationIssue(
  path: string,
  issue: string | ValidationIssueInput,
  defaultCode: string
): ValidationIssue {
  if (typeof issue === "string") {
    return {
      path,
      code: defaultCode,
      message: issue,
    };
  }

  return {
    path: issue.path ?? path,
    code: issue.code || defaultCode,
    message: issue.message,
  };
}

function normalizeValidatorIssues(
  path: string,
  result: FieldValidatorResult,
  defaultCode: string
): ValidationIssue[] {
  if (result === true) {
    return [];
  }

  if (result === false) {
    return [
      {
        path,
        code: defaultCode,
        message: `Invalid value for field: ${path}`,
      },
    ];
  }

  if (Array.isArray(result)) {
    return result.map((issue) => normalizeValidationIssue(path, issue, defaultCode));
  }

  return [normalizeValidationIssue(path, result, defaultCode)];
}

// ──────────────────────────────────────────────────────────────────────────────
// Validation helpers (extracted from validate())
// ──────────────────────────────────────────────────────────────────────────────

function checkMissingRequired(
  parentKey: string,
  key: string,
  value: any,
  def: any,
  errors: string[]
): { missing: boolean } {
  if (value === undefined || value === null) {
    const path = parentKey ? `${parentKey}.${key}` : key;
    if (!isOptional(def)) {
      errors.push(`Missing required field: ${path}`);
    }
    return { missing: true };
  }
  return { missing: false };
}

function checkImmutable(
  parentKey: string,
  key: string,
  value: any,
  def: any,
  existing: Record<string, any> | undefined,
  errors: string[]
): { immutableViolation: boolean } {
  if (
    def.isImmutable &&
    existing &&
    existing[key] !== undefined &&
    value !== existing[key]
  ) {
    const path = parentKey ? `${parentKey}.${key}` : key;
    errors.push(`Field is immutable: ${path}`);
    return { immutableViolation: true };
  }
  return { immutableViolation: false };
}

function runCustomValidator(
  parentKey: string,
  key: string,
  value: any,
  def: any,
  errors: string[],
  issues?: ValidationIssue[]
): { invalid: boolean } {
  const validator = getValidator(def);
  if (validator && value !== undefined && value !== null) {
    const path = parentKey ? `${parentKey}.${key}` : key;
    const normalizedIssues = normalizeValidatorIssues(path, validator(value), "invalid_value");
    if (normalizedIssues.length > 0) {
      errors.push(...normalizedIssues.map((issue) => issue.message));
      if (issues) {
        issues.push(...normalizedIssues);
      }
      return { invalid: true };
    }
  }
  return { invalid: false };
}

function validateStringField(
  parentKey: string,
  key: string,
  value: any,
  def: any,
  errors: string[]
) {
  const path = parentKey ? `${parentKey}.${key}` : key;
  if (typeof value !== "string") {
    errors.push(`Field ${path} must be string`);
    return;
  }

  const enumValues = getEnumValues(def);
  if (Array.isArray(enumValues)) {
    const enumError = validateEnum(path, value, enumValues);
    if (enumError) {
      errors.push(enumError);
    }
  }
}

function validateNumberField(
  parentKey: string,
  key: string,
  value: any,
  def: any,
  errors: string[]
) {
  const path = parentKey ? `${parentKey}.${key}` : key;
  if (typeof value !== "number") {
    errors.push(`Field ${path} must be number`);
    return;
  }

  const enumValues = getEnumValues(def);
  if (Array.isArray(enumValues)) {
    const enumError = validateEnum(path, value, enumValues);
    if (enumError) {
      errors.push(enumError);
    }
  }
}

function validateBooleanField(
  parentKey: string,
  key: string,
  value: any,
  _def: any,
  errors: string[]
) {
  const path = parentKey ? `${parentKey}.${key}` : key;
  if (typeof value !== "boolean") {
    errors.push(`Field ${path} must be boolean`);
  }
}

function validateObjectChildren(
  parentKey: string,
  obj: any,
  shape: Record<string, any>,
  errors: string[],
  issues: ValidationIssue[],
  existing: Record<string, any> | undefined,
  piiEnforcement: PIIEnforcement,
  logger?: { warn: (msg: string) => void }
) {
  for (const [childKey, childDef] of Object.entries(shape) as [
    string,
    FieldBuilder<any>
  ][]) {
    let childValue = obj[childKey];
    const existingChild =
      existing && typeof existing === "object" ? (existing as any)[childKey] : undefined;

    // Apply defaults before required checks
    const { value: withDefault, applied } = applyDefault(childDef, childValue);
    if (applied) {
      obj[childKey] = withDefault;
      childValue = withDefault;
    }

    // Required check
    const { missing } = checkMissingRequired(
      parentKey,
      childKey,
      childValue,
      childDef,
      errors
    );
    if (missing) continue;

    const { immutableViolation } = checkImmutable(
      parentKey,
      childKey,
      childValue,
      childDef,
      existing,
      errors
    );
    if (immutableViolation) continue;

    const { shortCircuit } = enforcePIIField(
      parentKey,
      childKey,
      childValue,
      childDef,
      piiEnforcement,
      errors,
      logger
    );
    if (shortCircuit) continue;

    // Custom validator (per-field)
    const { invalid } = runCustomValidator(
      parentKey,
      childKey,
      childValue,
      childDef,
      errors,
      issues
    );
    if (invalid) continue;

    // Type-specific validation (string/number/boolean/object/array/ref)
    // This will recurse into nested objects via validateObjectField → validateObjectChildren
    validateByType(
      parentKey,
      childKey,
      childValue,
      childDef,
      errors,
      issues,
      existingChild,
      piiEnforcement,
      logger
    );
  }
}

function validateObjectField(
  parentKey: string,
  key: string,
  value: any,
  def: any,
  errors: string[],
  issues: ValidationIssue[],
  existing: Record<string, any> | undefined,
  piiEnforcement: PIIEnforcement,
  logger?: { warn: (msg: string) => void }
) {
  const path = parentKey ? `${parentKey}.${key}` : key;
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    errors.push(`Field ${path} must be object`);
    return;
  }
  const objShape = getShape(def);
  if (objShape)
    validateObjectChildren(path, value, objShape, errors, issues, existing, piiEnforcement, logger);
}

function validateArrayOfStrings(
  parentKey: string,
  key: string,
  arr: any[],
  itemDef: any,
  errors: string[]
) {
  const path = parentKey ? `${parentKey}.${key}` : key;
  if (!arr.every((v) => typeof v === "string")) {
    errors.push(`Field ${path} must be string[]`);
    return;
  }
  const enumValues = getEnumValues(itemDef);
  if (Array.isArray(enumValues)) {
    const enumError = validateEnum(path, arr, enumValues);
    if (enumError) {
      errors.push(enumError);
    }
  }

  const validator = getValidator(itemDef);
  if (validator) {
    arr.forEach((v, idx) => {
      if (!validator(v)) {
        errors.push(`Invalid value for field: ${path}[${idx}]`);
      }
    });
  }
}

function validateArrayOfNumbers(
  parentKey: string,
  key: string,
  arr: any[],
  itemDef: any,
  errors: string[]
) {
  const path = parentKey ? `${parentKey}.${key}` : key;
  if (!arr.every((v) => typeof v === "number")) {
    errors.push(`Field ${path} must be number[]`);
  }

  const enumValues = getEnumValues(itemDef);
  if (Array.isArray(enumValues)) {
    const enumError = validateEnum(path, arr, enumValues);
    if (enumError) {
      errors.push(enumError);
    }
  }

  const validator = getValidator(itemDef);
  if (validator) {
    arr.forEach((v, idx) => {
      if (!validator(v)) {
        errors.push(`Invalid value for field: ${path}[${idx}]`);
      }
    });
  }
}

function validateArrayOfBooleans(
  parentKey: string,
  key: string,
  arr: any[],
  _itemDef: any,
  errors: string[]
) {
  const path = parentKey ? `${parentKey}.${key}` : key;
  if (!arr.every((v) => typeof v === "boolean")) {
    errors.push(`Field ${path} must be boolean[]`);
  }

  const validator = getValidator(_itemDef);
  if (validator) {
    arr.forEach((v, idx) => {
      if (!validator(v)) {
        errors.push(`Invalid value for field: ${path}[${idx}]`);
      }
    });
  }
}

function validateArrayOfObjects(
  parentKey: string,
  key: string,
  arr: any[],
  itemDef: any,
  errors: string[],
  issues: ValidationIssue[],
  existing: any,
  piiEnforcement: PIIEnforcement,
  logger?: { warn: (msg: string) => void }
) {
  const path = parentKey ? `${parentKey}.${key}` : key;

  if (
    !Array.isArray(arr) ||
    !arr.every((v) => typeof v === "object" && v !== null && !Array.isArray(v))
  ) {
    errors.push(`Field ${path} must be object[]`);
    return;
  }

  const itemShape = getShape(itemDef);
  if (!itemShape) return;

  arr.forEach((item, idx) => {
    const itemParent = `${path}[${idx}]`;
    const memberErrorCount = errors.length;
    const existingItem = Array.isArray(existing) ? existing[idx] : undefined;
    for (const [childKey, childDef] of Object.entries(itemShape) as [
      string,
      FieldBuilder<any>
    ][]) {
      let childValue = (item as any)[childKey];
      const existingChild =
        existingItem && typeof existingItem === "object"
          ? (existingItem as any)[childKey]
          : undefined;

      const { value: withDefault, applied } = applyDefault(
        childDef,
        childValue
      );
      if (applied) {
        (item as any)[childKey] = withDefault;
        childValue = withDefault;
      }

      // Required check (path-aware)
      const { missing } = checkMissingRequired(
        itemParent,
        childKey,
        childValue,
        childDef,
        errors
      );
      if (missing) continue;

      const { immutableViolation } = checkImmutable(
        itemParent,
        childKey,
        childValue,
        childDef,
        existingItem,
        errors
      );
      if (immutableViolation) continue;

      const { shortCircuit } = enforcePIIField(
        itemParent,
        childKey,
        childValue,
        childDef,
        piiEnforcement,
        errors,
        logger
      );
      if (shortCircuit) continue;

      // Custom validator (path-aware)
      const { invalid } = runCustomValidator(
        itemParent,
        childKey,
        childValue,
        childDef,
        errors,
        issues
      );
      if (invalid) continue;

      // Type-specific validation (recurses into nested object/array/ref)
      validateByType(
        itemParent,
        childKey,
        childValue,
        childDef,
        errors,
        issues,
        existingChild,
        piiEnforcement,
        logger
      );
    }

    // Object-member invariants inspect typed children with their defaults applied.
    // Do not call them with malformed child data or suppress checks on later members.
    if (errors.length === memberErrorCount) {
      runCustomValidator("", itemParent, item, itemDef, errors, issues);
    }
  });
}

function validateArrayField(
  parentKey: string,
  key: string,
  value: any,
  def: any,
  errors: string[],
  issues: ValidationIssue[],
  existing: any,
  piiEnforcement: PIIEnforcement,
  logger?: { warn: (msg: string) => void }
) {
  const path = parentKey ? `${parentKey}.${key}` : key;
  if (!Array.isArray(value)) {
    errors.push(`Field ${key} must be an array`);
    return;
  }
  const itemType = def.itemType?.type;
  if (itemType === "string")
    return validateArrayOfStrings(parentKey, key, value, def.itemType, errors);
  if (itemType === "number")
    return validateArrayOfNumbers(parentKey, key, value, def.itemType, errors);
  if (itemType === "boolean")
    return validateArrayOfBooleans(parentKey, key, value, def.itemType, errors);
  if (itemType === "object")
    return validateArrayOfObjects(
      parentKey,
      key,
      value,
      def.itemType,
      errors,
      issues,
      existing,
      piiEnforcement,
      logger
    );
  if (itemType === "ref") {
    const expectedType = (def.itemType as any).refType;
    value.forEach((ref: any, idx: number) => {
      if (
        !ref ||
        typeof ref !== "object" ||
        ref === null ||
        typeof ref.type !== "string" ||
        typeof ref.id !== "string" ||
        (expectedType && ref.type !== expectedType)
      ) {
        errors.push(
          `Field ${path}[${idx}] must be a reference object with type: ${expectedType}`
        );
      }
    });
    const refShape = getShape(def.itemType);
    if (refShape) {
      const existingRefs = Array.isArray(existing) ? existing : [];
      value.forEach((ref: any, idx: number) => {
        if (ref && typeof ref === "object" && ref !== null) {
          const existingRef = existingRefs[idx];
          for (const [childKey, childDef] of Object.entries(refShape) as [
            string,
            FieldBuilder<any>
          ][]) {
            const childPath = `${path}[${idx}].${childKey}`;
            let childValue = ref[childKey];
            const existingChild =
              existingRef && typeof existingRef === "object"
                ? (existingRef as any)[childKey]
                : undefined;
            const { value: withDefault, applied } = applyDefault(
              childDef,
              childValue
            );
            if (applied) {
              ref[childKey] = withDefault;
              childValue = withDefault;
            }
            if (
              (childValue === undefined || childValue === null) &&
              !isOptional(childDef)
            ) {
              errors.push(`Missing required field: ${childPath}`);
              continue;
            }

            const { immutableViolation } = checkImmutable(
              `${path}[${idx}]`,
              childKey,
              childValue,
              childDef,
              existingRef,
              errors
            );
            if (immutableViolation) continue;

            const { shortCircuit } = enforcePIIField(
              `${path}[${idx}]`,
              childKey,
              childValue,
              childDef,
              piiEnforcement,
              errors,
              logger
            );
            if (shortCircuit) continue;

            const childValidator = getValidator(childDef);
            if (
              childValidator &&
              childValue !== undefined &&
              childValue !== null
            ) {
              const normalizedIssues = normalizeValidatorIssues(
                childPath,
                childValidator(childValue),
                "invalid_value"
              );
              if (normalizedIssues.length > 0) {
                errors.push(...normalizedIssues.map((issue) => issue.message));
                issues.push(...normalizedIssues);
                continue;
              }
            }

            validateByType(
              `${path}[${idx}]`,
              childKey,
              childValue,
              childDef,
              errors,
              issues,
              existingChild,
              piiEnforcement,
              logger
            );
          }
        }
      });
    }
    return;
  }
  errors.push(`Field ${path} has unsupported array item type`);
}

function validateRefField(
  parentKey: string,
  key: string,
  value: any,
  def: any,
  errors: string[],
  _existing: any,
  _piiEnforcement: PIIEnforcement,
  _logger?: { warn: (msg: string) => void }
) {
  const path = parentKey ? `${parentKey}.${key}` : key;
  if (
    typeof value !== "object" ||
    value === null ||
    typeof value.type !== "string" ||
    typeof value.id !== "string"
  ) {
    errors.push(`Field ${path} must be { type: string; id: string }`);
    return;
  }

  const expectedType = (def as any).refType;
  if (expectedType && value.type !== expectedType) {
    errors.push(
      `Field ${path} must reference type: ${expectedType} (got ${value.type})`
    );
  }
}

function validateByType(
  parentKey: string,
  key: string,
  value: any,
  def: any,
  errors: string[],
  issues: ValidationIssue[],
  existing: any,
  piiEnforcement: PIIEnforcement,
  logger?: { warn: (msg: string) => void }
) {
  const path = parentKey ? `${parentKey}.${key}` : key;
  switch (def.type) {
    case "string":
      return validateStringField(parentKey, key, value, def, errors);
    case "number":
      return validateNumberField(parentKey, key, value, def, errors);
    case "boolean":
      return validateBooleanField(parentKey, key, value, def, errors);
    case "object":
      return validateObjectField(
        parentKey,
        key,
        value,
        def,
        errors,
        issues,
        existing,
        piiEnforcement,
        logger
      );
    case "array":
      return validateArrayField(
        parentKey,
        key,
        value,
        def,
        errors,
        issues,
        existing,
        piiEnforcement,
        logger
      );
    case "ref":
      return validateRefField(parentKey, key, value, def, errors, existing, piiEnforcement, logger);
    default:
      errors.push(`Unknown type for field ${path}: ${def.type}`);
  }
}

export function createSchema<S extends SchemaShape>(
  _shape: S,
  entityType: string,
  options: SchemaOptions = {
    version: "1.0.0",
    table: "",
    schemaValidator: () => true,
    piiEnforcement: "none",
    unknownFields: SCHEMA_UNKNOWN_FIELDS_POLICIES[0],
    identity: SCHEMA_IDENTITY_POLICIES[0],
    schemaUpgrade: undefined,
  }
): Schema<S> {
  const strictLimits = copyStrictValidationLimits(options.strictValidationLimits);
  const systemFields = {
    type: field.string().immutable().system(),
    version: field.string().immutable().system().validator(validateSemVer),
  };

  const version = options.version || "1.0.0";
  const store = options.table || "";

  // Optional schema-level upgrader supplied by the caller via options.schemaUpgrade
  const schemaUpgrade: SchemaUpgradeSpec | undefined = (options as any)
    .schemaUpgrade;

  const schema: Schema<S> = {
    // 🔗 Define the schema shape
    _shape: {
      ...systemFields,
      ..._shape,
    } as S,

    // 🔗 Metadata about the schema
    meta: { entityType, version },

    // 🔗 Validate input against the schema
    validate(input: unknown, existing?: Record<string, any>) {
      const errors: string[] = [];
      const issues: ValidationIssue[] = [];
      const result: any = {};
      const piiMode: PIIEnforcement = options.piiEnforcement ?? "none";

      if (typeof input !== "object" || input === null) {
        return { valid: false, errors: ["Input must be an object"] } as any;
      }
      let strictInputSnapshot: Record<string, any> | undefined;
      if (options.unknownFields === "reject") {
        const snapshot = snapshotStrictInput(input, strictLimits);
        if (!snapshot.valid) {
          return {
            valid: false,
            errors: ["Strict validation complexity limit exceeded."],
            issues: [
              {
                path: "root",
                code: "validation_complexity_limit",
                message: "Strict validation complexity limit exceeded.",
              },
            ],
          } as any;
        }
        strictInputSnapshot = snapshot.value;
        const scanState: UnknownFieldScanState = {
          remainingObjects: strictLimits.maxNodes,
          limitExceeded: false,
        };
        let locations: string[];
        try {
          locations = unknownFieldLocations(
            strictInputSnapshot,
            schema._shape,
            "root",
            scanState,
          );
        } catch {
          return {
            valid: false,
            errors: ["Strict validation complexity limit exceeded."],
            issues: [
              {
                path: "root",
                code: "validation_complexity_limit",
                message: "Strict validation complexity limit exceeded.",
              },
            ],
          } as any;
        }
        if (scanState.limitExceeded) {
          return {
            valid: false,
            errors: ["Strict validation complexity limit exceeded."],
            issues: [
              {
                path: "root",
                code: "validation_complexity_limit",
                message: "Strict validation complexity limit exceeded.",
              },
            ],
          } as any;
        }
        if (locations.length > 0) {
          return {
            valid: false,
            errors: locations.map(
              (location) => `Unknown fields are not allowed at ${location}.`,
            ),
            issues: locations.map((location) => ({
              path: location,
              code: "unknown_fields",
              message: `Unknown fields are not allowed at ${location}.`,
            })),
          } as any;
        }
      }
      // Work on a non-mutating copy that includes system defaults for first-time objects
      let working: Record<string, any>;
      try {
        working =
          strictInputSnapshot ??
          (typeof input === "object" && input !== null
            ? deepClone(input as any)
            : { ...(input as any) });
      } catch {
        return {
          valid: false,
          errors: ["Input could not be safely cloned."],
          issues: [
            {
              path: "root",
              code: "unsafe_input",
              message: "Input could not be safely cloned.",
            },
          ],
        } as any;
      }
      const providedFieldNames = new Set(Object.keys(working));
      if (working.type == null) working.type = entityType;
      if (working.version == null) working.version = version;

      // ── Schema-level upgrade (runs once before any field checks) ─────────────
      const fromVersion = String(working.version ?? "0.0.0");
      const toVersion = String(version);
      if (schemaUpgrade && cmpSemver(fromVersion, toVersion) < 0) {
        const upgradeRes = applySchemaUpgrade(schemaUpgrade, { ...working }, {
          from: fromVersion,
          to: toVersion,
          entityType,
          describe: () => schema.describe(),
        });
        if (!upgradeRes || upgradeRes.ok !== true || !upgradeRes.value) {
          const errs = upgradeRes?.errors?.length
            ? upgradeRes.errors
            : [`Failed to upgrade entity from v${fromVersion} to v${toVersion}`];
          errors.push(...errs);
          // Stop early if the schema-level migration itself failed
          return { valid: false, errors } as any;
        }
        // Use the upgraded value as our new working copy
        for (const k of Object.keys(working)) delete (working as any)[k];
        Object.assign(working, upgradeRes.value);
        // Ensure system defaults remain correct after user migration
        working.type = entityType;
        working.version = toVersion;
      }

      if (
        options.identity === "exact" &&
        (working.type !== entityType || working.version !== version)
      ) {
        return {
          valid: false,
          errors: ["Schema type or version does not match the contract."],
          issues: [
            {
              path: "root",
              code: "schema_identity_mismatch",
              message: "Schema type or version does not match the contract.",
            },
          ],
        } as any;
      }

      for (const key in schema._shape) {
        const def = schema._shape[key];
        let value = working[key];
        const existingField =
          existing && typeof existing === "object" ? (existing as any)[key] : undefined;

        if (!def) {
          errors.push(`Field definition missing for: ${key}`);
          continue;
        }

        // Apply defaults before required/validation checks
        const { value: withDefault, applied } = applyDefault(def, value);
        if (applied) {
          working[key] = withDefault;
          value = withDefault;
        }

        // 1) Required
        const { missing } = checkMissingRequired("", key, value, def, errors);
        if (missing) continue;

        // 2) Immutable
        const { immutableViolation } = checkImmutable(
          "",
          key,
          value,
          def,
          existing,
          errors
        );
        if (immutableViolation) continue;

        // 3) PII enforcement (may short-circuit)
        const { shortCircuit } = enforcePIIField(
          "",
          key,
          value,
          def,
          piiMode,
          errors,
          console
        );
        if (shortCircuit) continue;

        // A local validator for this field that returns errors instead of pushing into the outer array
        const validateField = (val: any): string[] => {
          const localErrors: string[] = [];
          const localIssues: ValidationIssue[] = [];
          const { invalid } = runCustomValidator(
            "",
            key,
            val,
            def,
            localErrors,
            localIssues
          );
          if (!invalid) {
            validateByType("", key, val, def, localErrors, localIssues, existingField, piiMode, console);
          }
          issues.push(...localIssues);
          return localErrors;
        };

        // First pass validation
        let fieldValue = value;
        let fieldErrors = validateField(fieldValue);

        // Attempt upgrade if invalid and an upgrader exists and entity is older than schema
        const entityFrom = String(working.version ?? "0.0.0");
        const entityTo = String(version);
        const fieldTo = String((def as any)._version ?? entityTo);
        const hasUpgrader = typeof (def as any)._upgrade === "function";

        if (
          fieldErrors.length > 0 &&
          hasUpgrader &&
          cmpSemver(entityFrom, entityTo) < 0
        ) {
          const up = (def as any)._upgrade as (
            value: any,
            ctx: {
              entityFrom: string;
              entityTo: string;
              fieldTo: string;
              fieldName: string;
            }
          ) => { ok: boolean; value?: any; error?: string };

          const res = up(fieldValue, {
            entityFrom,
            entityTo,
            fieldTo,
            fieldName: key,
          });
          if (res && res.ok) {
            fieldValue = res.value;
            fieldErrors = validateField(fieldValue);
          } else {
            fieldErrors.push(
              res?.error ||
                `Failed to upgrade field ${key} from v${entityFrom} to v${entityTo}`
            );
          }
        }

        result[key] = fieldValue;
        // Apply or record errors
        if (fieldErrors.length !== 0) {
          errors.push(...fieldErrors);
          continue;
        }
      }

      if (errors.length === 0 && options.schemaValidator) {
        const castValue = result as Infer<S>;
        const validationContext: SchemaValidationContext = Object.freeze({
          wasProvided: (fieldName: string) => providedFieldNames.has(fieldName),
        });
        if (!options.schemaValidator(castValue, validationContext)) {
          errors.push("Schema-level validation failed.");
        }
      }

      return {
        valid: errors.length === 0,
        value: result as Infer<S>,
        errors,
        issues,
      };
    },

    // specific validator for a schema to allow conditional validation
    schemaValidator: options.schemaValidator!, // <== expose it here!

    /**
     * Runs the optional schema-level upgrade function once, without validating.
     * Useful for offline migrations or testing migration logic.
     */
    upgrade(
      input: Record<string, any>,
      log?: (msg: string) => void
    ): {
      ok: boolean;
      value?: Record<string, any>;
      errors?: string[];
    } {
      const fromVersion = String((input as any)?.version ?? "0.0.0");
      const toVersion = String(version);
      if (!schemaUpgrade || cmpSemver(fromVersion, toVersion) >= 0) {
        // Nothing to do – already current or no upgrader provided.
        return {
          ok: true,
          value: { ...input, type: entityType, version: toVersion },
        };
      }
      const res = applySchemaUpgrade(
        schemaUpgrade,
        { ...(input as any) },
        {
          from: fromVersion,
          to: toVersion,
          entityType,
          describe: () => schema.describe(),
          log,
        }
      );
      if (res && res.ok && res.value) {
        const out = { ...res.value, type: entityType, version: toVersion };
        return { ok: true, value: out };
      }
      return {
        ok: false,
        errors: res?.errors?.length
          ? res.errors
          : [`Failed to upgrade entity from v${fromVersion} to v${toVersion}`],
      };
    },

    /**
     * Recursively validates entity references defined in this schema.
     *
     * Traverses fields of type `ref` and arrays of `ref` and resolves each target
     * entity using the provided `resolveEntity` function. When `autoValidate` is
     * enabled (default) and the field's `refPolicy` is `eager`, the referenced
     * entity's schema is fetched and validated via `validateComposition` up to
     * `maxDepth` levels.
     *
     * Skips fields not listed in `onlyFields` when provided. Prevents cycles via
     * a `visited` set in `validatorContext`.
     *
     * @param entity The root entity to validate (must include `type` and `id`).
     * @param options Options controlling traversal and resolution behavior.
     * @param options.resolveEntity Function to resolve a referenced entity by type and id.
     * @param options.validatorContext Internal context (visited set) to prevent cycles.
     * @param options.maxDepth Maximum depth for recursive validation (default: 5).
     * @param options.onlyFields Optional whitelist of field names to validate.
     * @param options.log Optional logger for traversal/debug output.
     *
     * @throws Error if a broken reference is encountered (target cannot be resolved).
     */
    async validateComposition(entity, options) {
      const {
        resolveEntity,
        validatorContext = { visited: new Set() },
        maxDepth = 5,
        log,
      } = options;

      const entityKey = `${(entity as any).type}:${(entity as any).id}`;
      if (validatorContext.visited.has(entityKey)) {
        log?.(`Skipping already visited entity ${entityKey}`);
        return;
      }
      validatorContext.visited.add(entityKey);
      log?.(`Validating composition for entity ${entityKey}`);

      for (const [key, def] of Object.entries(schema._shape)) {
        // NEW: skip if not in onlyFields
        if (options.onlyFields && !options.onlyFields.includes(key)) {
          log?.(`Skipping field ${key} (not in onlyFields)`);
          continue;
        }

        const autoValidate = (def as any).autoValidate !== false;
        const refPolicy = (def as any).refPolicy ?? "eager";
        const value = (entity as any)[key];
        if (!value) continue;

        if (def.type === "ref") {
          const refType = (def as any).refType as string;
          if (!refType)
            throw new Error(`Missing refType for reference field ${key}`);
          const ref = value as { type: string; id: string };
          if (ref.type && ref.type !== refType) {
            throw new Error(
              `Reference type mismatch for field ${key}: expected ${refType}, got ${ref.type}`
            );
          }
          const target = await options.resolveEntity(refType, ref.id);
          if (!target)
            throw new Error(
              `Broken reference: ${refType} ${ref.id} in field ${key}`
            );
          log?.(`Resolved ${refType} ${ref.id} from field ${key}`);

          if (autoValidate && refPolicy === "eager") {
            const targetSchema = getSchemaForType(refType);
            if (options.maxDepth! > 0 && targetSchema) {
              await targetSchema.validateComposition(target, {
                ...options,
                maxDepth: options.maxDepth! - 1,
              });
            }
          }
          // Handle array of refs: type === "array" and itemType?.type === "ref"
        } else if (def.type === "array" && def.itemType?.type === "ref") {
          const refType = (def.itemType as any).refType as string;
          if (!refType)
            throw new Error(`Missing refType for reference array field ${key}`);
          const refs = value as Array<{ type: string; id: string }>;
          for (const ref of refs) {
            if (ref.type && ref.type !== refType) {
              throw new Error(
                `Reference type mismatch for field ${key}: expected ${refType}, got ${ref.type}`
              );
            }
            const target = await options.resolveEntity(refType, ref.id);
            if (!target)
              throw new Error(
                `Broken reference: ${refType} ${ref.id} in field ${key}`
              );
            log?.(`Resolved ${refType} ${ref.id} from field ${key}`);

            if (autoValidate && refPolicy === "eager") {
              const targetSchema = getSchemaForType(refType);
              if (options.maxDepth! > 0 && targetSchema) {
                await targetSchema.validateComposition(target, {
                  ...options,
                  maxDepth: options.maxDepth! - 1,
                });
              }
            }
          }
        }
      }
    },

    /**
     * Returns the configured table name for this schema.
     *
     * @throws Error if no store/table name has been defined for this schema.
     */
    tableName(): string {
      if (!store || store === "") {
        throw new Error("Store is not defined for this schema");
      }
      return store;
    },

    serialize(
      input: Record<string, any>,
      options: SerializeOptions = {}
    ): Record<string, any> {
      if (typeof input !== "object" || input === null) {
        return {};
      }

      const serialized: Record<string, any> = {};
      for (const [key, def] of Object.entries(schema._shape)) {
        if (!shouldIncludeField(def, options)) {
          continue;
        }

        if (!Object.prototype.hasOwnProperty.call(input, key)) {
          continue;
        }

        const value = serializeFieldValue(def, (input as any)[key], options);
        if (value !== undefined) {
          serialized[key] = value;
        }
      }

      return serialized;
    },

    /**
     * Transforms an input object for persistence by applying PII protection
     * according to field annotations (e.g., encryption and hashing).
     *
     * @param input The raw entity data.
     * @param encryptFn Function used to encrypt sensitive values.
     * @param hashFn Function used to hash sensitive values.
     * @returns A new object safe to store.
     */
    prepareForStorage(
      input: Record<string, any>,
      encryptFn: (value: any) => string,
      hashFn: (value: any) => string
    ): Record<string, any> {
      return piiPrepareForStorage(_shape, input, encryptFn, hashFn);
    },

    /**
     * Reverses storage transformations for read paths (e.g., decrypts values)
     * according to PII annotations, returning a consumer-friendly object.
     *
     * @param stored Data retrieved from storage.
     * @param decryptFn Function used to decrypt values that were encrypted on write.
     * @returns A new object suitable for application consumption.
     */
    prepareForRead(
      stored: Record<string, any>,
      decryptFn: (value: string) => any
    ): Record<string, any> {
      return piiPrepareForRead(_shape, stored, decryptFn);
    },

    /**
     * Produces a log-safe copy of the provided data by redacting or pseudonymizing
     * PII fields in accordance with field annotations.
     *
     * @param data Arbitrary data to sanitize for logging.
     * @param pseudonymFn Function producing stable pseudonyms for sensitive values.
     * @returns A copy safe to emit to logs.
     */
    sanitizeForLog(
      data: Record<string, any>,
      pseudonymFn: (value: any) => string
    ): Record<string, any> {
      return piiSanitizeForLog(_shape, data, pseudonymFn);
    },

    /**
     * Returns a list of fields annotated with PII metadata for auditing purposes.
     * Each entry includes classification, required action, and optional log policy.
     */
    getPiiAudit(): Array<{
      field: string;
      classification: PIIClassification;
      action: PIIAction;
      logHandling?: PIILogHandling;
      purpose?: string;
    }> {
      return piiGetPiiAudit(_shape);
    },

    /**
     * Produces a copy of stored data suitable for data deletion flows by scrubbing
     * or blanking PII per field annotations.
     *
     * @param stored Data as persisted.
     * @returns A copy with PII removed or neutralized for deletion.
     */
    scrubPiiForDelete(stored: Record<string, any>): Record<string, any> {
      return piiScrubPiiForDelete(_shape, stored);
    },

    /**
     * Returns a normalized description of the schema suitable for documentation
     * or UI rendering (type, optionality, enum values, PII flags, etc.).
     */
    describe() {
      const description: Record<string, any> = {};
      for (const [key, def] of Object.entries(schema._shape)) {
        description[key] = {
          type: def.type,
          optional: isOptional(def),
          immutable: !!def.isImmutable,
          system: !!def.isSystem,
          description: def._description ?? "",
          version: def._version ?? "",
          deprecated: (def as any).deprecated ?? false,
          deprecatedVersion:
            (def as any).deprecatedVersion === undefined
              ? null
              : (def as any).deprecatedVersion,
          enum: getEnumValues(def as any) ?? null,
          refType: (def as any).refType ?? null,
          pii:
            !def._pii || def._pii.classification === "none" ? null : def._pii,
          exposure: def._exposure ?? "public",
        };
      }

      return {
        entityType,
        version,
        hasSchemaUpgrade: !!schemaUpgrade,
        shape: description,
      };
    },
  };

  // Register the schema globally
  globalSchemaRegistry.set(entityType, schema);
  return schema;
}

/**
 * Retrieves a previously registered schema by its `entityType` from the
 * in-process global schema registry.
 */
export function getSchemaForType(type: string): Schema<any> | undefined {
  return globalSchemaRegistry.get(type);
}

/**
 * Returns all schemas registered in the in-process global registry.
 */
export function getAllSchemas(): Schema<any>[] {
  return Array.from(globalSchemaRegistry.values());
}

/**
 * Renders a schema into a simplified descriptor for front-end consumption.
 * Intended for documentation and admin tooling rather than validation.
 */
export function renderSchemaDescription(
  schema: Schema<any>
): {
  title: string;
  fields: Array<{
    name: string;
    type: FieldType;
    optional: boolean;
    description: string;
    deprecated: boolean;
    pii?: string;
    exposure: "public" | "internal";
  }>;
} {
  const meta = schema.describe();
  return {
    title: `${meta.entityType} (v${meta.version})`,
    fields: Object.entries(meta.shape).map(([name, def]) => ({
      name,
      type: def.type,
      optional: def.optional,
      description: def.description,
      deprecated: def.deprecated,
      pii: def.pii ? def.pii.classification : undefined,
      exposure: def.exposure,
    })),
  };
}
