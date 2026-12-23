# Contributing to Mantle

Mantle is pre-alpha and does not accept outside code contributions yet. Bug reports and feature ideas are welcome
as GitHub issues. Everyone taking part follows the [Code of Conduct](CODE_OF_CONDUCT.md).
Outside code contributions will open once a CLA is in place (constitution VIII.2); the CLA bot will be linked here.

## How work moves

Mantle follows spec-driven development (constitution IX): constitution, specify, plan (ADR), tasks, implement,
review, verify, release. The owner approves every spec, every ADR and every merge.

1. Every change maps to a spec in `specs/`, an ADR in `docs/adr/`, or a task issue.
2. Branch from `main`; open a pull request using the template. Fill in tests run, red-proofs and claim labels.
3. CI must pass. The single required check is `ci-gate`, which aggregates secret scanning (gitleaks), workflow
   linting (zizmor, actionlint), SAST (Semgrep), dependency vulnerabilities and licenses (OSV-Scanner) and the
   commit-email privacy scan. See `docs/repo-settings.md`.
4. Pull requests are squash-merged by the owner after code-owner review. Keep the PR title a good commit subject.

## Commit identity

Commits must use a GitHub noreply address (`ID+login@users.noreply.github.com`). CI rejects anything else, including
in commit trailers and the PR description. Optional local hooks:

```bash
pre-commit install --hook-type pre-commit --hook-type pre-push
```

## Licensing

Community code is AGPL-3.0-only. Code under `ee/` is under its own license and is never imported by community code.
