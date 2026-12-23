# Going public: checklist and status

Decision: Bryan, 2026-12-23, make `maethrillian-mysterium/mantle` public while it is developed in the open.
This file maps the industry checklists to this repository. Sources:

- OpenSSF Open Source Project Security Baseline (OSPS), Level 1 and selected Level 2 controls:
  https://baseline.openssf.org/versions/2026-08-28-checklist.md
- Google Open Source, "Preparing for release": https://opensource.google/docs/releasing/preparing/
- GitGuardian, "Safely open-source software": https://blog.gitguardian.com/safely-open-source-software-best-practices/

Status: DONE (in the repo now), PR (in an open PR), OWNER (only the owner can do it), LATER (not needed to flip).

## Before the flip (blocking)

| item | source | status |
|---|---|---|
| OSI-approved license in a standard `LICENSE` file; manifests declare it | OSPS-LE-02.01, LE-03.01; Google | PR 4 (`LICENSE` AGPL-3.0, `ee/LICENSE`, every `package.json` `AGPL-3.0-only`) |
| Full-history secret scan of every ref, including `refs/pull/*` | GitGuardian; OSPS-BR-07.01 | DONE 2026-12-23: gitleaks 8.30.1 over all 9 refs, no leaks |
| No personal emails, internal hostnames or IPs in history, PR text or comments | Google; hardening skill 7.5 | DONE 2026-12-23: every author/committer is a GitHub noreply or `noreply@anthropic.com`; only RFC 1918 / `.lan` placeholders in test fixtures; PR titles, bodies and comments clean |
| No generated executables or unreviewable binaries in version control | OSPS-QA-05.01, 05.02 | DONE (none in `main` or the scaffold) |
| README says what it is and how to build it | Google; OSPS-DO-01.01, DO-07.01 | DONE |
| How to report defects | OSPS-DO-02.01 | DONE (issue templates, README) |
| Security contact and private reporting with a response timeframe | OSPS-VM-01.01, VM-02.01, VM-03.01 | DONE (`SECURITY.md`); OWNER: private vulnerability reporting is switched on by the settings kit once public |
| Contribution process, or a statement that contributions are not accepted | OSPS-GV-03.01 | DONE (`CONTRIBUTING.md`: issues welcome, code contributions after the CLA) |
| Code of conduct | Google; GitHub community profile | DONE (`CODE_OF_CONDUCT.md`, Contributor Covenant 2.1) |
| Public forum for questions and proposals | OSPS-GV-02.01 | DONE (GitHub issues) |
| Dependency list for direct dependencies | OSPS-QA-02.01 | PR 4 (`package.json` files and `pnpm-lock.yaml`) |
| Untrusted CI metadata passed through `env:`, privileged credentials kept from untrusted code, default token read-only | OSPS-BR-01.01, BR-01.03, AC-04.01 | DONE (zizmor clean; `permissions: contents: read`; `pull_request` only, never `pull_request_target`) |
| Name cleared for public use | Google | OWNER: "Mantle" is a placeholder pending a trademark check (accepted risk: a rename later is cheap) |

## The flip and right after (owner)

| item | source | status |
|---|---|---|
| Require 2FA for every org member | OSPS-AC-01.01 | OWNER: org Settings > Authentication security |
| Org base permission "No permission" or "Read"; new collaborators get least privilege | OSPS-AC-02.01 | OWNER: org Settings > Member privileges |
| Change visibility to public | OSPS-QA-01.01 | OWNER: repo Settings > General > Danger zone |
| Fork PR workflows from outside contributors need approval | OSPS-BR-01.03 | OWNER, MANUAL: repo Settings > Actions > General > "Require approval for all external contributors" (the kit only sets the private-repo fork policy) |
| No self-hosted runners on this repo | GitHub security hardening for Actions | OWNER: keep runners GitHub-hosted |
| Apply the settings kit: `main` ruleset (no direct commits, no deletion, required `ci-gate`, owner review), tag ruleset, Actions policy, secret scanning and push protection, private vulnerability reporting | OSPS-AC-03.01, AC-03.02, QA-03.01; GitHub | OWNER: `docs/repo-settings.md`, after PR 3 merges |
| Agent identity is not the owner (owner cannot approve own PRs) | hardening skill 6 | OWNER: give `caradon-harness` Write on the repo (free on a public repo) and reconnect Claude's GitHub as it |
| CodeQL and Scorecard start running | GitHub; OpenSSF Scorecard | DONE in PR 3: both workflows skip while private and run once public |
| Renovate can read the repo and its preset | estate | OWNER: grant the Renovate bot access in the new org; the preset is `ranklancer/renovate-config` |

## Later (before v1.0)

| item | source |
|---|---|
| CLA bot, then open code contributions | constitution VIII.2; OSPS-LE-01.01 |
| Unique release versions, changelog, signed releases with SBOM | OSPS-BR-02.01, BR-04.01, BR-06.01 |
| Threat model / security assessment published | OSPS-SA-03.01 (spec 001 already requires an Opus review before v0.1) |
| Copyright and license headers in source files | Google (optional for AGPL projects that ship `LICENSE`) |
| Scorecard badge in the README after the first published run | OpenSSF Scorecard |
