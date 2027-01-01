# Repository settings and CI security baseline

Settings are code: `tools/repo-hardening/mantle.settings.json` is the desired state, applied and read back by the
vendored kit (`tools/repo-hardening/`, see `VENDORED.md`). Nobody clicks settings by hand. Changes go through a PR
that edits the settings file, then a re-run of the kit by the owner.

## Classification (updated 2026-12-23, after the move to the organization)

| item | value |
|---|---|
| owner | `maethrillian-mysterium` organization (moved from `ranklancer` on or before 2026-12-23; the old URL redirects) |
| visibility | public since 2026-12-23 |
| ecosystems | npm/pnpm (TypeScript monorepo, ADR-0001), GitHub Actions, container image (later) |
| agents open PRs | yes, as a machine account (write, not admin, not a code owner); see "Who authors and who approves" |
| review profile | `owner-review`: 1 approval from the code owner (`ranklancer`), stale approvals dismissed |

## What the kit applies

| area | setting | why |
|---|---|---|
| merging | squash only, commit message from commit messages | one clean commit per change; the PR body is scanned separately |
| merging | auto-merge on, "update branch" suggested, head branches deleted on merge | PRs merge when green and approved; no stale branches |
| features | wiki off, projects off | docs live in the repo, under review |
| `main` ruleset | PR required, 1 code-owner approval, stale approvals dismissed, conversations resolved, linear history, no force-push, no deletion, strict up-to-date, required check `ci-gate` pinned to the GitHub Actions app, **no bypass actors** | nothing reaches `main` without CI and the owner, admins included |
| tag ruleset `v*` | no update, delete or force-move of release tags; only admins create them | release tags are immutable |
| Actions | GitHub-owned actions only, SHA pinning required, default token read-only, workflows cannot approve PRs, outside contributors' workflows need approval (set by hand), 30-day retention | supply-chain surface and token blast radius kept minimal |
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

Organization plans allow rulesets, required checks, auto-merge and a merge queue on private repos. GitHub secret
scanning, push protection and CodeQL on a private repo still need the paid GitHub Secret Protection / Code Security
add-ons; until then the compensating controls are gitleaks in CI and pre-commit, and Semgrep. At the public flip, add
(all free for public repos):

- CodeQL (`.github/workflows/codeql.yml`, JavaScript/TypeScript and Actions; skipped while private).
- Secret scanning and push protection.
- Private vulnerability reporting (then update `SECURITY.md`).
- OpenSSF Scorecard (`.github/workflows/scorecard.yml`, skipped while private), then the README badge.
- The pre-public scrub of all history and refs (hardening skill section 7.5).

The full go-public checklist and its status is in [going-public.md](going-public.md).

## Who authors and who approves

GitHub never lets a PR's author approve it, and the `owner-review` profile requires one code-owner approval. So agent
PRs must be opened by an identity other than the owner's: a machine user with Write (no admin) on this repo, or a
GitHub App. Agents and bots author; the owner approves and merges. If agents push as the owner, every PR deadlocks.

## Applying (owner only)

Cloud agent sessions cannot write repository settings (the session proxy refuses them, whatever the account's
role), so the owner runs the kit from their own machine with their own `gh` login:

```bash
gh auth status                      # must show an org owner with admin on maethrillian-mysterium/mantle
cd tools/repo-hardening
./apply-repo-settings.sh maethrillian-mysterium/mantle --config mantle.settings.json --repo-dir ../..            # dry-run
./apply-repo-settings.sh maethrillian-mysterium/mantle --config mantle.settings.json --repo-dir ../.. --apply    # apply + read-back
```

Read the dry-run output before `--apply`. The read-back report lands in `~/repo-settings-readbacks/`; it, not the
exit code, is the proof. Apply only after `ci-gate` has run green on a PR, or every PR is blocked by a check that
never reports.
