# Plan 001: v0.1 approve/reject

- Spec: [spec.md](spec.md). Stack: [ADR-0001](../../docs/adr/0001-stack.md). Contract: [ADR-0002](../../docs/adr/0002-request-contract.md).
- Status: DRAFT for owner approval (gate: plan)

## Approach

Build the thinnest end-to-end path first (create request, push, decide, callback), then add the hardening around it in thin vertical slices. Each slice lands as its own PR with tests and red-proofs.

## Layout

```
apps/server/                 Fastify service
  src/http/                  routes (one file per resource), auth hooks, CSRF, rate limits
  src/domain/                request state machine, policies, decisions (pure, no I/O)
  src/store/                 Postgres access, migrations, outbox, audit chain
  src/workers/               timer sweeper, callback dispatcher, push sender, checkpoint writer
  src/crypto/                field encryption, signing, key loading by reference
apps/inbox/                  React + Vite PWA, service worker
packages/contract/           openapi.yaml + generated types and validators
packages/n8n-nodes-mantle/   "Send and Wait for Approval" node
ee/                          commercial code (empty), separate license
```

## Key design choices

| Concern | Choice | Why |
|---|---|---|
| State machine | Pure function `transition(state, event) -> state` in `domain/`; persisted with `UPDATE ... WHERE status = $expected` | One compare-and-set for decision, expiry and cancel (AC3.3) |
| Timers | `due_at` column + sweeper using `FOR UPDATE SKIP LOCKED` every 5 s | No broker; safe with several replicas later |
| Outbox | `outbox` table written in the decision transaction; dispatcher worker | AC4.1, retries survive restarts |
| Audit | `audit` table, INSERT-only grant for the app role, advisory lock around append, Ed25519 via `node:crypto` | AC6.1, AC6.2 |
| Field encryption | AES-256-GCM per field, data key wrapped by a key-encryption key loaded by reference; `key_id` stored per value | AC9.1 |
| Sessions | `openid-client` code flow + PKCE; server-side session table; `__Host-` cookie | AC3.1a |
| Validation | Request bodies validated against the OpenAPI schema (generated validators) | One source of truth (constitution VI) |
| Testing | Vitest; integration tests against real Postgres (Testcontainers); e2e with n8n in a container | Constitution VII |

## Slices (each one PR)

1. **Scaffold:** pnpm workspace, TypeScript strict, ESLint, Vitest, contract package with the ADR-0002 schema, server boots with `/healthz`, route-auth enumeration test (AC3.4) in place from day one, LICENSE and `ee/` boundary lint.
2. **Store and audit:** migrations, request table, audit chain, INSERT-only role, verifier, checkpoint writer.
3. **Ingest:** integration keys, `POST /v1/requests`, idempotency, allowlist, rate limits, cancel and read.
4. **Decide:** OIDC login, sessions, CSRF, inbox decision API, compare-and-set, verdict store.
5. **Callback:** outbox dispatcher, Standard Webhooks signing, send-time SSRF checks, `receiver_gone`.
6. **Policies and expiry:** sweeper, reminders, `timed_out` outcomes.
7. **Push and PWA:** VAPID, subscriptions, coalescing, inbox UI.
8. **n8n node and pilot:** community node, e2e test, SIEM v2 wiring, latency measurement.
9. **Release hardening:** Compose file, keys runbook, backup and restore test, Opus security review.

## Risks

- Postgres INSERT-only grants need a separate migration role; the app must never run as the owner role.
- n8n community node waiting semantics: confirm the node can put an execution into the waiting state itself (slice 8 spike first); fall back to documenting HTTP Request plus Wait node.
