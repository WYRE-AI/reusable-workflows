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
- `.github/workflows/mcp-coverage-ratchet.yml` — fails a PR when Vitest
  coverage drops below the base commit (see below).
- `.github/workflows/mcp-pinned-bugs.yml` — fails when an expected-fail
  (`.fails`) bug test does not cite a tracking issue (see below).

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

## Coverage ratchet and pinned expected-fail bug tests

Two reusable pull-request checks for the `*-mcp` fleet, from the software
factory upgrades Aaron approved (Leeroy transcript `t1791u`, Dec 21 2026).

### Coverage ratchet: `mcp-coverage-ratchet.yml`

Fails a PR when Vitest coverage on **lines, statements, functions or
branches** drops below the same metric on the PR's base commit.

- The PR side is measured on the PR head commit
  (`github.event.pull_request.head.sha`).
- The baseline is measured on the base commit
  (`github.event.pull_request.base.sha`) in a separate `git worktree`, with its
  own `npm ci` and the same coverage command. Alternatively set `baseline-file` to a
  committed `coverage-summary.json`; it is read from the **base** commit, so a PR
  cannot lower its own baseline.
- A metric fails when `PR < base - tolerance`. `tolerance` is in percentage points
  and defaults to `0`.
- If the base produces no coverage summary (for example the base predates
  coverage), the check passes with a "no baseline" note.
- The job summary gets a Markdown table of base, PR, delta and result per
  metric.
- The comparison lives in `scripts/coverage-ratchet.mjs` (pure Node, no
  dependencies). The workflow checks this repository out at
  `job.workflow_sha` to get it, so the script always matches the pinned version.

The caller needs `@vitest/coverage-v8` (or another Vitest coverage provider) in
`devDependencies`, at the same major version as its `vitest`. If the coverage
command does not write `coverage/coverage-summary.json` on the PR head, the
check fails.

| Input | Default | Purpose |
| --- | --- | --- |
| `node-version` | `'22'` | Node.js version |
| `coverage-command` | `npx --no-install vitest run --coverage.enabled --coverage.reporter=json-summary` | Runs tests with coverage |
| `summary-path` | `coverage/coverage-summary.json` | json-summary report path |
| `tolerance` | `'0'` | Allowed drop per metric, in percentage points |
| `baseline-file` | `''` | Committed baseline summary, read from the base commit |
| `base-ref` | `''` | Base commit; empty = PR base sha, else default branch |
| `working-directory` | `'.'` | Package directory |

### Pinned expected-fail bug tests: `mcp-pinned-bugs.yml`

Encode a known bug as a Vitest expected-fail test whose title cites the
tracking issue:

```ts
it.fails('WYREAI-1234: list returns duplicate devices', async () => {
  const devices = await client.listDevices();
  expect(new Set(devices.map((d) => d.id)).size).toBe(devices.length);
});
```

- While the bug exists, the test body fails, so the expected-fail test
  passes and the normal test job stays green.
- The moment a fix lands, the body passes and Vitest fails the run with
  `Expect test to fail`. That is the signal to remove `.fails` and close the issue.
- `scripts/check-pinned-bugs.mjs` scans `*.test.*` / `*.spec.*` files for
  `it.fails`, `test.fails` and `describe.fails` (including `.each` and modifiers such
  as `.concurrent`). Comments, strings and regex literals are ignored. Every
  expected-fail test must cite `WYREAI-<number>` or `#<number>` in its title;
  otherwise the check fails with a file/line annotation. The job summary lists
  every active pinned bug.
- This check does not run the tests. The unexpected-pass failure comes from
  the repo's normal test job, so keep running `npm test` there.

| Input | Default | Purpose |
| --- | --- | --- |
| `node-version` | `'22'` | Node.js version for the checker |
| `paths` | `''` | Space-separated files or directories to scan; empty = whole repo |

### Caller snippet for `*-mcp` repos

Add to the repo's `.github/workflows/ci.yml` (or `release.yml` pull_request
path). Replace `<sha>` with the full 40-character commit SHA of this repository
that you are pinning; do not pin to a branch or tag.

```yaml
on:
  pull_request:
    branches: [main]
  push:
    branches: [main]

jobs:
  coverage-ratchet:
    if: github.event_name == 'pull_request'
    permissions:
      contents: read
      packages: read
    uses: WYRE-AI/reusable-workflows/.github/workflows/mcp-coverage-ratchet.yml@<sha>

  pinned-bugs:
    if: github.event_name == 'pull_request'
    permissions:
      contents: read
    uses: WYRE-AI/reusable-workflows/.github/workflows/mcp-pinned-bugs.yml@<sha>
```

Both workflows declare only read permissions, so a pull_request caller job
can call them with read-only permissions and no `secrets:`.

### SHA pinning

Every third-party action in these workflows is pinned to a full commit SHA
with the version in a comment, the same as the other workflows here. Callers
should pin these reusable workflows by full commit SHA too. To find the SHA
for a commit:

```bash
gh api repos/WYRE-AI/reusable-workflows/commits/main --jq .sha
```

### Self-tests

```bash
node --test scripts/*.test.mjs
```

`.github/workflows/ci.yml` runs these unit tests and calls both reusable
workflows against the fixtures in `test/fixtures/`.
