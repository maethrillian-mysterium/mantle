# Vendored files

Copied unchanged from `ranklancer/catalog` at commit `91e64eb41460bba0a9308338efc9ff7e85b60780` (2026-12-20). Do not edit them here:
change the canonical copy in catalog (Opus-tier adversarial review, red-proofs, mutation suite), then re-copy and
update the hashes below. The kit's self-tests and mutation suite live in catalog (`tools/repo-hardening/tests/`)
and run against catalog's own settings file, so they are not copied.

| file | source path | sha256 |
|---|---|---|
| tools/repo-hardening/apply-repo-settings.sh | tools/repo-hardening/apply-repo-settings.sh | `54b1908f6bf760714d8b8c7338a32192755468a0cbcf04d60f31536fea7fdb80` (local patch, see below) |
| tools/repo-hardening/email-privacy.sh | tools/repo-hardening/email-privacy.sh | `75d6c86f8ab53184ace02a323816552c5dc51cd9bb905201799e057bda69bb38` |
| tools/repo-hardening/ruleset-main.json | tools/repo-hardening/ruleset-main.json | `ba32e6d3b7814e55d1a44ed360f0e55f9f948b3e6c2822932354d41d8d2035fb` |
| tools/repo-hardening/ruleset-tags.json | tools/repo-hardening/ruleset-tags.json | `e4de23152a545cb1ecbcce0ae09547a466e61d44f978037b5c53c49236c5d097` |
| tools/repo-hardening/ruleset-tags-create.json | tools/repo-hardening/ruleset-tags-create.json | `e96e31f8189014f872175308cd3567399ed29012264bab48d88b8c778922e1f6` |
| scripts/check-commit-emails.sh | scripts/check-commit-emails.sh | `a2a77da98fb94a99289eeba336d575c42f6c001c37b62dda899c9e4ae3f89f74` |
| scripts/ci-push-emails.sh | scripts/ci-push-emails.sh | `61f72627cddcaae6e53b8120b6eaa9776bed74400d0d7d94467ed46c9139a9ba` |
| scripts/ci-base-fresh.sh | scripts/ci-base-fresh.sh | `7ef425d3595fe77ec414c04a962d56f5f7beb7d623ff7537f39d36cebdb2ea27` |

Adapted (not verbatim): `scripts/ci-docs-only.sh` (docs allowlist adds `specs/` and `.specify/`), `scripts/ci-gate.sh`
(Mantle's job list), `zizmor.yml` (catalog's staging exception removed).

## Local patch (not yet in catalog)

`apply-repo-settings.sh`: the no-weaken guard's `isset` now treats an object as set only if one of its values is set.
GitHub reads back `pull_request.dismissal_restriction` as `{"enabled":false,"allowed_actors":[]}`, which the old
check reported as a dropped parameter, so every `--apply` against a live ruleset was refused. The catalog hash
before the patch was `9808e523cbe5f7094943ce946c51e43121c5e31bd6530a6827a2395874c9cd50`. Cases and the red proof:
`tools/repo-hardening/tests/weaken-fields.sh`. Port the same change to catalog, then re-copy and drop this section.
