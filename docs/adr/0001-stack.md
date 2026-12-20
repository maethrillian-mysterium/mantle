# ADR-0001: TypeScript monorepo on Node.js and Postgres

- Status: Accepted by owner in principle 2026-12-20 (chat); pending PR approval
- Deciders: Bryan (owner)
- Date: 2026-12-20

## Context

Mantle v0.1 needs a server (ingest API, policy timers, decisions, signed callbacks, audit), a PWA inbox with Web Push, and an n8n community node. The roadmap adds SAML SSO, SCIM provisioning, Zapier and Workato adapters, client SDKs, and an AGPL/commercial open-core split. The builder is one owner plus AI agents, so one toolchain and one shared contract matter more than raw runtime efficiency.

Constraints:
- n8n community nodes must be TypeScript ([n8n docs](https://docs.n8n.io/integrations/creating-nodes/)).
- The PWA is TypeScript in practice.
- SAML and SCIM are hard to get right; a maintained, permissively licensed implementation is strongly preferred over hand-rolling.

## Options

| Option | For | Against |
|---|---|---|
| **A. TypeScript monorepo (Node.js LTS)** | One language across server, PWA, n8n node and SDKs; contract types shared; [Ory Polis](https://github.com/ory/polis) (formerly BoxyHQ Jackson, Apache-2.0) embeds as an npm library for SAML SSO and SCIM 2.0; same stack as AGPL open-core peers Cal.com and Documenso | Larger container and memory than Go; npm supply-chain surface needs active controls |
| B. Go server + TypeScript PWA and node | Single static binary; matches the owner's existing Go CI | Two languages; contract types generated twice; SAML/SCIM assembled from smaller libraries (for example zitadel/saml, elimity-com/scim) |
| C. Python (FastAPI) | Fast to prototype | Third language; no advantage for the node or PWA |

## Decision

Option A. A pnpm-workspace monorepo:

```
apps/server      Fastify API, policy engine, notifier, callback dispatcher
apps/inbox       React + Vite PWA (service worker, Web Push)
packages/contract  OpenAPI 3.1 spec + generated types and validators
packages/n8n-nodes-mantle  n8n community node "Send and Wait for Approval"
ee/              commercial code (empty in v0.1), never imported by community code
```

- Runtime: Node.js active LTS. Framework: Fastify. Data: Postgres only (timers and outbox via `SELECT ... FOR UPDATE SKIP LOCKED`), versioned SQL migrations.
- Identity: `openid-client` for generic OIDC in v0.1 (tested with Authentik); Ory Polis embedded in v0.3 for SAML and SCIM.
- Push: Web Push with VAPID keys (`web-push`).
- Shipping: one container image plus Postgres, via a hardened Docker Compose file following the estate compose doctrine.

## Consequences

- npm supply chain is the main new risk. Controls: committed lockfile, `pnpm install --frozen-lockfile`, Dependabot with cooldown, OSV scan and `npm audit` in CI, SBOM per release, minimal dependencies as a review criterion.
- Contract-first: handlers and the n8n node import generated types; contract drift fails the type check.
- Revisit if measured memory or latency on the homelab misses the v0.1 targets (p95 request-to-notification under 5 s, decision-to-resume under 2 s).
