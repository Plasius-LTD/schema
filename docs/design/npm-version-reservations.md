# Reserved npm release versions

The tokenless migration under site Story #2571 / Feature #1597 must preserve publication when npm has reserved a staged semver. Arcade's existing approved initial registration staged real 0.1.0. A patch dispatch incorrectly reused its existing release section as an unfinished retry; the publication run was cancelled during validation before any publisher step executed.

## Decision

Reuse the existing Schema main cd.yml/production OIDC pipeline and release-preparation flow. Add a reviewed, repository-owned `.github/npm-version-reservations.json` record with strict package identity, semver, npm stage ID, immutable source/run/attempt/artifact identity and SHA-256. No credential or archive content is stored. This record grants no staging or publication authority. Absent metadata preserves normal existing behavior; malformed, duplicate, mismatched or incomplete metadata fails closed.

A reserved current version cannot be reused as an unfinished release. A normal patch bump allocates the next version; `bump=none` refuses a reserved version. The selected target must not itself be reserved. Later retries of the new, unreserved version preserve normal idempotency. Publish-phase validation independently rejects a reserved version before package building and before the privileged publisher can start. Read-only packing remains read-only. No new dispatch bypass, token route or local publication is introduced.

The dependency-free helper performs bounded metadata validation only, outside production/OIDC. Tests must cover absent metadata, every invalid field, duplicate/oversize/symlink or unreadable files, correct package/source identity, semantic-version bounds, reserved-current patch selection versus none refusal, normal prepared-release retry, and direct-publish refusal. Exercise the actual workflow shell and retain all existing package/build/privacy/security/coverage gates with changed helper in combined LCOV. Document README, Unreleased and ADR before protected source/main CI and ordinary OIDC release.

Arcade records only its reviewed stage/artifact and adopts the verified Schema change through its existing Task #59. Stage cleanup happens only after its ordinary public release is verified. Keep the reservation as historical protection after rejection; never rewrite released history or treat the provider marker as usable software.

Inherited feature flag: `platform.public-artifact-integrity.enabled`. Mandatory release checks remain unconditional; no user-visible capability is introduced. Rollback holds publication and repairs metadata or source through review, never restoring credentials or manually promoting a staged archive.

## Metadata contract

The optional root `.github/npm-version-reservations.json` is schema version 1 with
exact `packageName`, `repository` and a `reservations` array (at most 32 records).
Every record has `version`, reason `npm-staged-registration`, UUID `stageId`,
40-hex `sourceCommit`, positive integer `workflowRunId`, `workflowRunAttempt` and
`artifactId`, and 64-hex `sha256`. Unknown fields, duplicates, unsafe versions,
identity mismatch, oversized/non-regular/symlink files or read failures reject.
Only absence means no reservations. Metadata is capped at 16 KiB and errors never
echo its content. The helper reads the repository-owned path; dispatch inputs
cannot supply or override a reservation file. Preserve the immutable stage and
artifact proof in the owning Task when adding a record.

The preparation and publish-validation workflows invoke this same helper. It is
not part of the published runtime package and cannot contact npm or create a
stage. Package-source and release metadata changes still require normal review,
exact source/main CI and the approved OIDC production workflow.

## Registry version identity

npm normalizes a package's version with `semver.clean` before indexing the public
registry record. Build metadata is excluded from that identity. Reservation
lookup and duplicate detection must therefore compare the core/prerelease
identity before `+`, while retaining the reviewed original metadata record.
Tests cover base-versus-build aliases, duplicate aliases, distinct prereleases
and the actual CLI. This correction remains within Task #95 and does not change
version allocation, package runtime APIs or publication authority.
