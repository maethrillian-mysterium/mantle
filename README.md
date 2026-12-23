# Mantle

[![ci](https://github.com/maethrillian-mysterium/mantle/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/maethrillian-mysterium/mantle/actions/workflows/ci.yml)
![status: pre-alpha](https://img.shields.io/badge/status-pre--alpha-orange)
![license: AGPL-3.0-only](https://img.shields.io/badge/license-AGPL--3.0--only-blue)

**A vendor-neutral human-in-the-loop approval layer for automation platforms and AI agents.**
A machine asks, a human decides, and Mantle proves who decided what.

Workflows in n8n (and later Workato, Zapier and agent frameworks) send Mantle an approval request. Mantle notifies
the right people through a web inbox and mobile push, records an authenticated decision, and resumes the waiting
workflow with a signed callback. Every request, decision, expiry and callback lands in a tamper-evident audit trail.

The first user is a SIEM triage agent running in shadow mode: it posts its verdict, an analyst approves or rejects
it, and the agreement between agent and human becomes measurable data.

## Status

Pre-alpha. **Phase 0 (foundations) is done**: the constitution, the stack and contract ADRs, and the v0.1 spec are
merged. The TypeScript scaffold and v0.1 (approve/reject from n8n, PWA inbox with push, OIDC sign-in, audit trail)
are in progress. Nothing here is ready to deploy.

| milestone | scope (from [spec 001](specs/001-v0.1-approve-reject/spec.md)) |
|---|---|
| v0.1 | n8n node, approve/reject, PWA inbox with Web Push, OIDC SSO (tested with Authentik), audit record |
| spec 002 | edit payload, choices, free-text feedback, escalation to other people |
| v0.2 | audit explorer UI and export |
| v0.3 | SAML SSO, SCIM provisioning, SIEM audit stream, Slack/Teams, Zapier/Workato |
| v1.0 | public release; teams, quorum, multi-tenant |

## Principles

From the [constitution](.specify/memory/constitution.md):

- **Fail closed, never fake a human.** Expiry is its own outcome, never an approval.
- **Identity is proven, never asserted.** Every decision is tied to an SSO identity. SSO and SCIM are free in every
  edition: no SSO tax.
- **The audit trail is the product.** Append-only, hash-chained, and searchable and exportable for free.
- **Secrets and sensitive data stay put.** Push notifications carry pointers, never alert content.

## Architecture

A pnpm-workspace TypeScript monorepo on Node.js LTS: one Fastify service (ingest API, policy timers, decisions,
signed callbacks, audit) on Postgres, a React + Vite PWA inbox with Web Push, a versioned OpenAPI contract that
every adapter imports, and an n8n community node. It ships as one container image plus Postgres. Decisions and
their trade-offs are recorded as ADRs in [docs/adr](docs/adr/):

- [ADR-0001: TypeScript monorepo on Node.js and Postgres](docs/adr/0001-stack.md)
- [ADR-0002: request contract](docs/adr/0002-request-contract.md)

## Repository layout

| path | contents |
|---|---|
| `apps/server` | Fastify API, policy engine, notifier, callback dispatcher |
| `apps/inbox` | React + Vite PWA inbox (service worker, Web Push) |
| `packages/contract` | OpenAPI 3.1 contract, generated types and validators |
| `packages/n8n-nodes-mantle` | n8n community node "Send and Wait for Approval" |
| `ee/` | commercial edition code under its own license; never imported by community code |
| `specs/` | feature specs (spec-driven development) |
| `docs/adr/` | architecture decision records |
| `.specify/memory/` | the project constitution |
| `tools/repo-hardening/` | repository settings as code (see [docs/repo-settings.md](docs/repo-settings.md)) |
| `scripts/` | CI gate and scanner scripts |

The `apps/`, `packages/` and `ee/` directories arrive with the scaffold.

## Development

Requires Node.js (active LTS) and pnpm.

```bash
pnpm install --frozen-lockfile
pnpm typecheck
pnpm test
```

Contributions follow spec-driven development and owner review; see [CONTRIBUTING.md](CONTRIBUTING.md) and the
[Code of Conduct](CODE_OF_CONDUCT.md). Questions and bug reports go to GitHub issues.

## Security

Report vulnerabilities privately as described in [SECURITY.md](SECURITY.md), never in a public issue.
CI runs secret scanning (gitleaks), SAST (Semgrep), dependency and license scanning (OSV-Scanner), workflow linting
(zizmor, actionlint) and a commit-email privacy check on every pull request; `main` is protected by a ruleset with
no bypass. Details are in [docs/repo-settings.md](docs/repo-settings.md).

## License

Mantle's community edition is licensed under the [GNU Affero General Public License v3.0 only](LICENSE)
(AGPL-3.0-only). Code under `ee/` is under its own license (`ee/LICENSE`). Outside contributions will require a
signed CLA once the repository is public.
