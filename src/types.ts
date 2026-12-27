import FieldBuilder, { type FieldExposure } from "./field.builder.js";
import { Infer } from "./infer.js";
import { PII, PIIAction, PIIClassification, PIILogHandling } from "./pii.js";
import type { FieldValidator, ValidationIssue } from "./validation.types.js";

export type FieldTypeMap = {
  string: string;
  number: number;
  boolean: boolean;
  object: Record<string, unknown>;
  "string[]": string[];
  "number[]": number[];
  "boolean[]": boolean[];
  "object[]": Record<string, unknown>[];
  ref: RefEntityId;
  "ref[]": RefEntityId[];
};

export type FieldType = keyof FieldTypeMap;

export type PIIEnforcement = "strict" | "warn" | "none";

/** Supported unknown-field policies in backwards-compatible order. */
export const SCHEMA_UNKNOWN_FIELDS_POLICIES = Object.freeze([
  "strip",
  "reject",
] as const);

/** Controls whether fields outside a schema shape are stripped or rejected. */
export type UnknownFieldsPolicy =
  (typeof SCHEMA_UNKNOWN_FIELDS_POLICIES)[number];

/** Supported schema-identity policies in backwards-compatible order. */
export const SCHEMA_IDENTITY_POLICIES = Object.freeze([
  "compatible",
  "exact",
] as const);

/** Controls exact enforcement of a schema's declared type and version. */
export type SchemaIdentityPolicy =
  (typeof SCHEMA_IDENTITY_POLICIES)[number];

// Schema-level upgrade support
/** Result returned by a schema upgrade function. */
export type SchemaUpgradeResult = {
  ok: boolean;
  /** Upgraded entity (must include all required fields for the new schema). */
  value?: Record<string, any>;
  /** Optional human-readable errors if upgrade fails. */
  errors?: string[];
};

/**
 * A function that upgrades an entity from an older schema version to a newer one.
 * It should be **pure** and not mutate its arguments.
 */
export type SchemaUpgradeFunction = (
  input: Record<string, any>,
  ctx: {
    from: string; // entity.version (or 0.0.0 if missing)
    to: string; // schema.meta.version
    entityType: string;
    /** Describe function for the target schema – useful for dynamic migrations. */
    describe: () => {
      entityType: string;
      version: string;
      shape: Record<string, any>;
    };
    log?: (msg: string) => void;
  }
) => SchemaUpgradeResult;

// Support for cascading (multi-step) upgrades
export type SchemaUpgradeStep = {
  /** The target version this step upgrades to (e.g., "1.1.0"). */
  to: string;
  /** The migration function that upgrades from the previous step's version to `to`. */
  run: SchemaUpgradeFunction;
};

/**
 * Schema-level upgrade specification can be either:
 *  - a single `SchemaUpgradeFunction` that handles any from->to, OR
 *  - an ordered array of steps, each targeting a specific `to` version, which
 *    will be applied sequentially to cascade from the oldest known version to the latest.
 */
export type SchemaUpgradeSpec = SchemaUpgradeFunction | SchemaUpgradeStep[];

/**
 * Presence-only metadata supplied to a schema-level validator.
 *
 * Raw input values are intentionally withheld. `wasProvided` distinguishes
 * an omitted optional field from an explicitly supplied `null`/`undefined`.
 */
export interface SchemaValidationContext {
  readonly wasProvided: (fieldName: string) => boolean;
}

/** Trusted schema-construction allocation limits for strict input validation. */
export interface StrictValidationLimits {
  /** Positive safe integer, at most1000000. Default10000. */
  readonly maxNodes: number;
  /** Positive safe integer, at most256. Default256. */
  readonly maxDepth: number;
}

export interface SchemaOptions {
  version?: string;
  table?: string;
  schemaValidator?: (
    value: any,
    context?: SchemaValidationContext,
  ) => boolean;
  piiEnforcement?: PIIEnforcement; // How should PII be enforced?
  /**
   * How validation handles properties not declared by the schema.
   *
   * `strip` preserves the historical behaviour. `reject` is intended for
   * trust boundaries where silently accepting extra data would be unsafe.
   */
  unknownFields?: UnknownFieldsPolicy;
  /** Copied once at construction; applies only when unknownFields is reject. */
  strictValidationLimits?: StrictValidationLimits;
  /**
   * `exact` rejects a mismatched `type` or `version` after any configured
   * upgrade. The backwards-compatible default validates only their field
   * shapes.
   */
  identity?: SchemaIdentityPolicy;
  schemaUpgrade?: SchemaUpgradeStep[] | SchemaUpgradeFunction | undefined; // Optional schema-level upgrader (single function or cascade steps)
}

export interface SerializeOptions {
  includeInternal?: boolean;
}

export type SchemaShape = Record<string, FieldBuilder<any>>;

export interface FieldDefinition<T = unknown> {
  type: FieldType;
  __valueType?: T;
  optional?: boolean;
  immutable?: boolean;
  description?: string;
  refType?: string;
  version?: string;
  deprecated?: boolean;
  deprecatedVersion?: string;
  system?: boolean;
  autoValidate?: boolean;
  refPolicy?: "eager" | "lazy";
  enum?: string[];
  _shape?: SchemaShape;
  pii?: PII;
  exposure?: FieldExposure;
  validator?: FieldValidator<T>;
}

export interface ValidateCompositionOptions {
  resolveEntity: (type: string, id: string) => Promise<any | null>;
  validatorContext?: { visited: Set<string> };
  maxDepth?: number;
  log?: (msg: string) => void; // Optional for trace/debug
  onlyFields?: string[]; // NEW
}



export interface Schema<T extends SchemaShape> {
  //// The shape of the schema.
  _shape: T;

  //// System metadata about the schema
  meta: { entityType: string; version: string };

  //// Methods for schema validation
  schemaValidator: (
    entity: Infer<T>,
    context?: SchemaValidationContext,
  ) => boolean;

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
  };

  // Validate an input object against the schema
  validate: (
    input: unknown,
    existing?: Record<string, any>
  ) => ValidationResult<Infer<T>>;

  // Validate an input object against the schema, with options for composition validation
  validateComposition: (
    entity: Infer<T>,
    options: ValidateCompositionOptions
  ) => Promise<void>;

  serialize: (
    input: Record<string, any>,
    options?: SerializeOptions
  ) => Record<string, any>;

  //// Optional methods for schema metadata

  // Get the tableName for this schema
  tableName?: () => string | undefined; // Optional method to get the table name

  //// 🔒 Optional methods for PII handling

  // 🔒 Auto-prepare for read (decrypt PII)
  prepareForRead(
    stored: Record<string, any>,
    decryptFn: (value: string) => any | null
  ): Record<string, any>;

  // 🔒 Auto-prepare for storage (encrypt/hash PII)
  prepareForStorage(
    input: Record<string, any>,
    encryptFn: (value: any) => string,
    hashFn: (value: any) => string
  ): Record<string, any>;

  // 🔒 Sanitize data for logging (e.g., redact PII)
  sanitizeForLog(
    data: Record<string, any>,
    pseudonymFn: (value: any) => string
  ): Record<string, any>;

  // 🔒 Get PII audit information
  getPiiAudit(): Array<{
    field: string;
    classification: PIIClassification;
    action: PIIAction;
    logHandling?: PIILogHandling;
    purpose?: string;
  }> | null;

  // 🔒 Scrub PII for deletion (e.g., clear or hash sensitive data)
  scrubPiiForDelete(stored: Record<string, any>): Record<string, any>;

  describe(): {
    entityType: string;
    version: string;
    shape: Record<
      string,
      {
        type: FieldType;
        optional: boolean;
        immutable: boolean;
        description: string;
        version: string;
        deprecated: boolean;
        deprecatedVersion: string | null;
        system: boolean;
        enum: string[] | null;
        refType: string | null;
        pii: PII | null;
        exposure: FieldExposure;
      }
    >;
  };
}

export type DeepReadonly<T> = {
  readonly [K in keyof T]: T[K] extends object
    ? T[K] extends (...args: any[]) => any
      ? T[K]
      : DeepReadonly<T[K]>
    : T[K];
};

export interface ValidationResult<T> {
  valid: boolean;
  value?: DeepReadonly<T>;
  errors?: string[];
  issues?: ValidationIssue[];
}

export type RefEntityId<T extends string = string> = {
  type: T;
  id: string;
};
