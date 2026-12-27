# ADR0019: Explicit strict validation budgets

Status: Accepted for isolated implementation.
Parent Story site2610 / Feature2604 / Epic2602; consumer spellcraft58/site2618.
Actor adoption inherits harmony.actor.knowledge.enabled, stored default off.

## Context and reuse

Schema1.5.10 strict validation already snapshots plain data without invoking
accessors, rejects sparse/decorated arrays/cycles and checks every unknown field.
Its fixed10000-node budget rejects complete30000-ID learned-spell snapshots and
4096 target records. Spellcraft must preserve the complete state, not select a
subset or bypass strict validation. Changing global defaults would also increase
unrelated feedback endpoint allocations.

## Decision

Add optional SchemaOptions.strictValidationLimits with exact positive safe integer
maxNodes/maxDepth. Omission preserves10000nodes/256depth. Explicit configuration
is copied once at schema creation; mutation cannot enlarge it later. Require both
fields, reject unknown/symbol/non-enumerable/accessor properties and non-plain
objects without invoking getters. Intrinsic ceilings1000000nodes/256depth bound
allocation and stack exposure; these are library guards, not production limits.
Malformed configuration throws invalid-strict-validation-limits. No coercion.

Use the same configured node budget for the safe snapshot and unknown-field
object walk. Field/type/identity/PII/member validation remains unchanged. No input
truncation, strip-mode workaround, second validator or per-request option exists.
Only the trusted host chooses a budget when constructing a schema. Per-field
array bounds, authentication, rate limits, request deadlines and world admission
remain the caller's responsibility. Existing schemas keep their previous guards.

## Validation and delivery

Tests precede code: default limits, exact/small/large bounds,30000 actual IDs and
4096 records, no skipped invalid tail fields, sparse/decorated/unknown/cyclic/
accessor data, copied settings and failed validation not invoking field hooks.
Retain existing feedback/security/identity tests. Run strict source and changed
test types/lint/build/pack/full audit and real coverage>=80%; every changed runtime
file must appear in LCOV. Installed actual packed ESM/CJS/.mts/.cts/browser tests
exercise the new option. Record actual cold timings without claiming the complete
Analyst250ms path, model confidence, native MCC authority or production capacity.

Document README/Unreleased and source CI/review before normal protected merge.
Publish only main/cd.yml/production after exact successful mainCI, then verify
registry bytes, package/SBOM provenance/signatures and installed consumers before
Spellcraft consumes a released version. No flag, voice, model or secret changes.
