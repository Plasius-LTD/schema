# TDR 0001: Object-array member validators

Task104 is a targeted dependency prerequisite of adaptive intent Story2665 /
Feature2606. The feature flag `harmony.actor.services.enabled` remains default off;
correct schema validation is unconditional and grants no gameplay access.

The existing object-array branch checked child fields but omitted the declared
member object's validator. Reuse `runCustomValidator` and its existing issue
normalization for the whole member, after defaults and successful child checks.
Pass the full indexed path, for example `outer.values[0]`. An earlier invalid
member must not suppress checks on a later validly typed member. Do not invoke a
whole-member invariant with missing or invalid child data. The input snapshot
remains detached, so defaults do not mutate the caller's value.

Seven requirement cases cover cross-field bounds, defaults, boolean/string/
structured issue results, ordinary object/primitive controls and invalid children.
Six failed before the fix; the malformed-child control already passed. Existing
primitive/ref arrays and all prior coverage, privacy and packaging gates remain.
The change uses existing schema/validation architecture; no new validator engine
or runtime dependency is added. Consumers adopt only the reviewed public release
from the normal main cd.yml / production OIDC workflow.

The runtime change produces a different content-named ESM chunk. Update only that
reviewed chunk pair in the exact package allowlist; retain stale/unreviewed-path
rejection. The actual rebuilt package is verified by `test:public-package` after installation
and build; the dependency-free `test:privacy` remains a pre-install check. Include
both policy and public-package verifier source in the integration coverage and
append its LCOV to the existing combined report, so no changed executable is
omitted. CI first exposed the integration test in the pre-install phase; preserve
that failed run and test the dependency-free ordering explicitly.
