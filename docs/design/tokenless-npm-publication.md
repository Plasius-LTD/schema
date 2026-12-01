# Tokenless npm publication

## Work and authority

Epic [1596](https://github.com/Plasius-LTD/plasius-ltd-site/issues/1596), Feature
[1597](https://github.com/Plasius-LTD/plasius-ltd-site/issues/1597), Story
[2571](https://github.com/Plasius-LTD/plasius-ltd-site/issues/2571), Schema Task
[92](https://github.com/Plasius-LTD/schema/issues/92). The inherited flag is
`platform.public-artifact-integrity.enabled`; mandatory publication integrity
and authentication checks cannot be disabled by it. No product capability changes.

The owner's 1 December 2026 requirement removes stored npm publishing credentials
from every repository. The later clarification requires repository publishing to
remain usable. GitHub release-preparation App credentials are separate and remain.

## Release contract

Only main `.github/workflows/cd.yml`, the `production` environment and its
GitHub-hosted publisher may release to npm. The sole authentication method is npm
Trusted Publishing, bound to the exact organisation, repository, `cd.yml` and
`production`. There is no `first_publication` input, credential branch, config
writer or automatic fallback. The old first-publication helper permanently
refuses execution, including previously valid enrollments, before reading any
credential or contacting the registry. Its compatibility tests remain.

Preserve package-specific build commands, exact-main/source-CI checks, immutable
artifact IDs/digests, package contents, disabled publication scripts, provenance,
registry verification, normal version preparation and generated release notes.
The publish step uses empty user/global npm configs so a runner's owner-session
configuration cannot become an authentication fallback. Repository `.npmrc` must
remain credential-free. No workflow creates a persistent publishing credential.

## Build without publication

Add `phase: pack` to the existing workflow. It runs the same `validate_and_pack`
read-only job from main, including the supplied full SHA, current main,
successful exact-SHA CI, version/tag, full validation, pack and SBOM checks. It
uploads the existing immutable artifacts. It cannot run preparation, dispatch,
publication, tag creation or GitHub release steps. It has read-only repository
permissions, no production environment and no OIDC permission. Dependency code
remains outside the privileged publication job. This mode is useful for reviewing the actual
pipeline archive and does not grant permission for local publication.

## Narrow Arcade registration exception

Only the owner-approved Arcade registration may use an existing interactive npm
owner session and 2FA to stage a real verified archive. No granular token, stored
secret, local direct publish, locally fabricated placeholder or stage approval is
allowed. The Arcade repository records its exact artifact/run/attempt/source and
review before staging. This exception does not apply to other new packages.

npm automatically creates a public `0.0.0-stage` registration marker for a new
package. The real staged version is unavailable to normal consumers and reserves
its semver. The marker is not a released application/library and must not be
consumed. Configure exact Trusted Publishing after registration; prepare a
different unused version through the normal pipeline and publish it with OIDC.
Do not assume OIDC can promote a staged version. After verifying the public
release, use interactive owner 2FA to reject the obsolete stage and verify its
removal. Record provider-generated marker disposition without claiming its removal
unless directly verified. Never unpublish a usable release as registration cleanup.

Sources: [npm Trusted Publishing](https://docs.npmjs.com/trusted-publishers/),
[staging behaviour](https://docs.npmjs.com/staged-publishing/),
[npm stage](https://docs.npmjs.com/cli/v12/commands/npm-stage/).

## Tests and completion

Requirements precede implementation: the old credential path must fail even with
valid enrollment/identity and a simulated registry 404; every workflow credential
reference and legacy dispatch input must be absent; pack mode must be unable to
publish; exact-source gates and the ordinary publish shell must preserve sealed
bytes, scripts-disabled publication, provenance and failure propagation. Exercise
the real dispatch/publish shell with synthetic values. Keep existing functional,
privacy, security, package and coverage requirements, including combined LCOV.

Verify source and main CI, then approved OIDC CD and registry integrity/provenance,
signatures and anonymous consumers before completing each repository. Metadata
absence alone does not prove publishing continuity. The 67 npm secret deletions
finished before the owner's later continuity clarification; repository release
verification remains an explicit open obligation. Rollback is to hold publication
or disable CD, never restore npm publishing secrets or bypass required checks.
