# TDR0002: Strict validation budget qualification

ADR0019 precedes source. Feature2604 actor adoption remains knowledge-off.

Require tests for default10000-node/256-depth compatibility; exact copied limits;
non-coercing safe integers and bounded ceilings; rejection without getters or
field-hook execution; complete30000-ID and4096-record validation including tail
invalid members/unknown fields. Smaller budgets reject, never truncate. Preserve
strict sparse/decorated-array, repeated-reference, cycle, custom-prototype and
identity/unknown-field cases. Both snapshot and unknown-object traversal use the
same budget. Run all existing suites and source/changed-test types/lint/build/pack/
audit, real combined LCOV>=80% and changed-runtime-file presence. Install actual
packed candidate with ESM/CJS/strict declarations/browser consumers. Retain initial
red failures and cold timings separately from the unchanged full250ms SLA.

Native source/main CI and transparent implementation review precede approved
main/cd.yml publication and exact public artifact qualification. No local publish,
unreleased consumer dependency, production actor rollout or semantic/GPU claim.
