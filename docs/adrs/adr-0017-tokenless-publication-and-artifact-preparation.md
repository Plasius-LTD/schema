# ADR-0017: Tokenless publication and artifact preparation

Status: Accepted for implementation under Schema #92 and site Story #2571.
Supersedes ADR-0016's stored-credential registration path.

## Context

The owner requires every repository to publish without stored npm credentials and
to retain a working release pipeline. New package registration requires an
existing registry identity before Trusted Publishing can be configured.

## Decision

Use only exact-main `cd.yml`/`production` npm OIDC publication. Remove the opt-in
credential path and retain the old helper only as a permanent refusal. Add a
read-only `pack` phase to the same workflow to build the same verified immutable
archive without running any publication or release step. Preserve package-specific
build behaviour, all source/coverage/security gates and release preparation.

Arcade alone has a separately approved interactive owner-session staging exception
for its real pipeline archive. npm's own registration marker is not a usable
release. The staged semver remains reserved, so normal OIDC publication uses a
different pipeline-prepared version; obsolete-stage rejection follows verified
public publication. No stage approval or local direct publication is permitted.

## Consequences

Credential fallback is impossible in the template. Trust must be configured and
an eligible ordinary OIDC release verified before claiming publishing continuity.
Unregistered packages without a separately approved supported route remain held.
Rollback holds publication instead of restoring stored credentials.

The inherited `platform.public-artifact-integrity.enabled` flag does not disable
mandatory authentication/integrity controls. No public capability is changed.
See the [design and acceptance tests](../design/tokenless-npm-publication.md).
