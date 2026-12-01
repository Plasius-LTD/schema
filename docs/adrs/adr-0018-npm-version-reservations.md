# ADR-0018: Preserve reserved npm versions in tokenless releases

- Status: Accepted
- Date: 2026-12-01
- Task: #95, site Story #2571 / Feature #1597

## Context

npm reserves a real staged version before it is public. The existing incomplete-release retry rule cannot infer that reservation from anonymous registry metadata, so it reused Arcade 0.1.0 despite an ordinary patch request.

## Decision

Use strict, repository-reviewed stage/source/artifact reservation metadata, read by a dependency-free helper outside OIDC authority. A reserved current version cannot take the retry path; none refuses it and a normal bump must select an unreserved target before writing version metadata. Publish validation independently refuses reservations before building or entering the privileged job. Absent metadata preserves ordinary packages and retries; invalid metadata stops release.

## Consequences

This adds no token route, local publication or stage-promotion permission. Recorded versions remain protected after stage cleanup. All normal build, CI, version/changelog, artifact, provenance and production controls remain. Real-shell regressions cover both reserved and ordinary retry behavior. See the [design](../design/npm-version-reservations.md) for the metadata contract and operator evidence.

Reservation comparison and duplicate detection use npm’s core/prerelease identity without build metadata, matching the registry’s version normalization.
