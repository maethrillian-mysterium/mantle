# Repository settings and CI security baseline

Settings are code: `tools/repo-hardening/mantle.settings.json` is the desired state, applied and read back by the
vendored kit (`tools/repo-hardening/`, see `VENDORED.md`). Nobody clicks settings by hand. Changes go through a PR
that edits the settings file, then a re-run of the kit by the owner.

## Classification (2026-12-20)

| item | value |
|---|---|
| owner | `ranklancer`, personal account (not an organization) |
| visibility | private; public at v1.0 |
| ecosystems | npm/pnpm (TypeScript monorepo, ADR-0001), GitHub Actions, container image (later) |
| agents open PRs | yes, as the machine account `caradon-harness` (write, not admin, not a code owner) |
| review profile | `owner-review`: 1 approval from the code owner (`ranklancer`), stale approvals dismissed |

## What the kit applies

| area | setting | why |
|---|---|---|
| merging | squash only, commit message from commit messages | one clean commit per change; the PR body is scanned separately |
| merging | auto-merge on, "update branch" suggested, head branches deleted on merge | PRs merge when green and approved; no stale branches |
| features | wiki off, projects off | docs live in the repo, under review |
| `main` ruleset | PR required, 1 code-owner approval, stale approvals dismissed, conversations resolved, linear history, no force-push, no deletion, strict up-to-date, required check `ci-gate` pinned to the GitHub Actions app, **no bypass actors** | nothing reaches `main` without CI and the owner, admins included |
| tag ruleset `v*` | no update, delete or force-move of release tags; only admins create them | release tags are immutable |
| Actions | GitHub-owned actions only, SHA pinning required, default token read-only, workflows cannot approve PRs, fork PR workflows off, 30-day retention | supply-chain surface and token blast radius kept minimal |
| dependencies | Dependabot alerts and security updates on; version updates by Renovate (14-day release-age cooldown) | known-vulnerable deps get fixed fast; new releases sit in quarantine first |

## CI scans (`.github/workflows/ci.yml`)

All third-party tools run as digest-pinned container images; Renovate bumps them.

| job | tool | what it catches | runs |
|---|---|---|---|
| `supply` | gitleaks | secrets in any commit of the PR range (or full history on `main`) | every PR and push |
| `supply` | zizmor, actionlint | insecure or broken workflows (injection, excessive permissions, unpinned actions) | every PR and push |
| `supply` | Semgrep CE (`p/default`, `p/typescript`, `p/nodejs`, `p/github-actions`) | SAST findings | every PR and push |
| `deps` | OSV-Scanner | known vulnerabilities in every lockfile, plus licenses outside `scripts/license-allowlist.txt` | non-docs PRs |
| `commit-emails` | `scripts/check-commit-emails.sh` | personal addresses or hostnames in commits, trailers, PR title and body | every PR and push |
| `ci-gate` | `scripts/ci-gate.sh` | aggregates the above; the single required check | every PR and push |

Added by the build thread as code lands: the `node` job (lint, typecheck, test), and for the container image
Trivy (image vulnerabilities), hadolint (Dockerfile lint) and an SBOM (CycloneDX) attached to each release.

## Plan limits and what changes at public v1.0

A private repo on a personal account cannot have GitHub secret scanning, push protection, CodeQL or private
vulnerability reporting. The compensating controls are gitleaks in CI and pre-commit, and Semgrep. At the public
flip, add (all free for public repos):

- CodeQL default setup (JavaScript/TypeScript, Actions).
- Secret scanning and push protection.
- Private vulnerability reporting (then update `SECURITY.md`).
- OpenSSF Scorecard action with SARIF upload and the README badge.
- The pre-public scrub of all history and refs (hardening skill section 7.5).

## Applying (owner only)

Cloud agent sessions cannot write repository settings, and `caradon-harness` is not an admin, so the owner runs the
kit from their own machine with their own `gh` login:

```bash
gh auth status                      # must show ranklancer with admin on ranklancer/mantle
cd tools/repo-hardening
./apply-repo-settings.sh ranklancer/mantle --config mantle.settings.json --repo-dir ../..            # dry-run
./apply-repo-settings.sh ranklancer/mantle --config mantle.settings.json --repo-dir ../.. --apply    # apply + read-back
```

Read the dry-run output before `--apply`. The read-back report lands in `~/repo-settings-readbacks/`; it, not the
exit code, is the proof. Apply only after `ci-gate` has run green on a PR, or every PR is blocked by a check that
never reports.
