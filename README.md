# WYRE-AI/reusable-workflows

Public host for the reusable GitHub Actions workflows called by the WYRE-AI
`*-mcp` server fleet. These live here — not in `WYRE-AI/.github` — because
GitHub requires a reusable workflow's host repository to be public when the
calling repository is public, and `WYRE-AI/.github` is private.

Only reusable workflows belong in this repo. Everything else (org community
health files, the activity notifier, docs) stays in `WYRE-AI/.github`.

## Workflows

- `.github/workflows/mcp-server-release.yml` — semantic-release → Docker/GHCR →
  MCPB bundle → MCP Registry publish → Trivy scan.
- `.github/workflows/mcp-server-deploy.yml` — Azure Container Apps deploy via
  OIDC, by immutable image digest.
- `.github/workflows/mcp-server-verify.yml` — build, lint, test only, with
  read-only permissions. For callers' `pull_request` runs (see below).

Callers pin by SHA:

```yaml
uses: WYRE-AI/reusable-workflows/.github/workflows/mcp-server-release.yml@<sha>
```

## Verifying the image

Images pushed by the `docker` job of `mcp-server-release.yml` are signed with
[cosign](https://docs.sigstore.dev/cosign/overview/) keyless signing (Sigstore,
GitHub OIDC). There is no signing key to manage or leak: the signature is tied
to the workflow identity that built the image. Signing is by image **digest**,
never by tag, in a separate `sign` job that checks out no code. That job needs
`id-token: write` and `packages: write` on the calling job, which callers
already grant (see the example below), and it needs no secret.

**cosign v3 or later is required.** Images are signed with cosign v3 (the
pinned installer ships v3.0.6), which uses the new Sigstore bundle format by
default. cosign v2 falls back to legacy verification and does not find the
signature.

To verify an image, resolve the tag to a digest, then verify the digest. Replace
`<repo>` with the connector repo name, for example `axcient-mcp`:

```bash
IMAGE=ghcr.io/wyre-ai/<repo>
DIGEST=$(docker buildx imagetools inspect "$IMAGE:latest" --format '{{json .Manifest.Digest}}' | tr -d '"')

cosign verify "$IMAGE@$DIGEST" \
  --certificate-identity-regexp '^https://github\.com/WYRE-AI/reusable-workflows/\.github/workflows/mcp-server-release\.yml@.+$' \
  --certificate-oidc-issuer https://token.actions.githubusercontent.com \
  --certificate-github-workflow-repository WYRE-AI/<repo>
```

- The certificate identity is this reusable workflow file. The `@.+` part
  matches whatever ref the calling repo pinned.
- `--certificate-github-workflow-repository` binds the signature to the
  calling repo, so an image signed from a different repo is rejected.
- Deploy by the `@sha256:...` digest, not a tag. Each release's job summary
  prints the digest and this command with the values filled in.
- Only images released after the calling repo bumps its pin to a version of this
  workflow that includes the `sign` job are signed. Older tags have no signature.
- Signing adds no SBOM or provenance attestation. The `docker` job sets
  `provenance: false` on purpose (see the comment on that step).
- A signature is recorded in the public Sigstore transparency log (Rekor), as for
  any keyless signature.
- Private calling repos skip signing by default, because the Rekor entry would
  publish the repo identity. The run's job summary says so. Set the
  `sign-private: true` input on the caller to sign anyway.
- MCP Registry publication waits for the `sign` job to succeed.

## Least privilege on pull_request

`mcp-server-release.yml` runs `verify` (build, lint, test) on every event and
everything else on push to main only. Inside this file the `verify` job already
declares `contents: read` + `packages: read`, uses no secret except the
automatic `GITHUB_TOKEN`, checks out with `persist-credentials: false` and
installs with `npm ci --ignore-scripts`. Publishing jobs are gated on
`github.event_name == 'push'`.

A reusable workflow cannot widen or remove the **caller's** grant, though. If
the calling job grants `contents: write`, `id-token: write` and friends plus
`secrets: inherit` and also fires on `pull_request`, those are the ceiling
for the PR run. And a caller job with read-only permissions cannot call
`mcp-server-release.yml` at all: its nested jobs request write scopes, and
GitHub rejects that at validation time even when the jobs would be skipped.

To drop the grant on pull requests, split the caller into one job per event.
The PR job calls `mcp-server-verify.yml`; the push job calls the release
workflow:

```yaml
on:
  push:
    branches: [main]
  pull_request:
    branches: [main]

jobs:
  verify:
    if: github.event_name == 'pull_request'
    permissions:
      contents: read
      packages: read
    uses: WYRE-AI/reusable-workflows/.github/workflows/mcp-server-verify.yml@<sha>

  release:
    if: github.event_name == 'push'
    permissions:
      actions: read
      contents: write
      issues: write
      pull-requests: write
      packages: write
      id-token: write
      security-events: write
    uses: WYRE-AI/reusable-workflows/.github/workflows/mcp-server-release.yml@<sha>
    with:
      server-name: example-mcp
      image-name: ghcr.io/wyre-ai/example-mcp
    # no `secrets: inherit`: the workflow only uses GITHUB_TOKEN
```

Notes for the caller change:

- The PR check name changes from `release / Build, Lint, Test` to
  `verify / Build, Lint, Test`. Update any branch protection or ruleset that
  requires the old name, or PRs will wait for a check that never reports.
  **Order matters:** the repin PR itself reports only the new name, so it cannot
  merge while branch protection or an effective ruleset still requires the old
  one. Remove the old required check from branch protection and from any
  effective ruleset that requires it before merging the caller change, then add
  `verify / Build, Lint, Test`. As of 2026-11-11 four repos require the old
  name: `syncro-mcp`, `ninjaone-mcp`, `nutanix-mcp` and `axcient-mcp`.
- Any `deploy` job that has `needs: release` keeps working: it only matters on
  push, where `release` still runs.
- `secrets: inherit` can be dropped from the push job too, for the release
  workflow only. It reads nothing but `GITHUB_TOKEN`, which is always
  available. `mcp-server-deploy.yml` is different: it declares its own
  `secrets:` and needs `AZURE_CLIENT_ID`, `AZURE_TENANT_ID` and
  `AZURE_SUBSCRIPTION_ID`, so a `deploy` job keeps them.
- A caller-level `permissions:` block cannot be made conditional on the event:
  `permissions` does not accept expressions. Separate jobs are the way.

Provenance: copied verbatim from `WYRE-AI/.github` at
`8c2360058e882a8afacfc4cebf840135789ef406` (itself adapted 2026-08-24 from the
public `wyre-technology/.github` during the org migration).
