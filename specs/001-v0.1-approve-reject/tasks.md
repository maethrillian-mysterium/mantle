# Tasks 001: v0.1 approve/reject

Each task names the acceptance criteria it satisfies. `[P]` = can run in parallel with its siblings. Tier: S = Sonnet builds, O = Opus builds or reviews.

## Slice 1: Scaffold
- [ ] T1.1 pnpm workspace, root tsconfig (strict), ESLint flat config, Vitest, `pnpm lint|typecheck|test` scripts. (S)
- [ ] T1.2 [P] `packages/contract`: `openapi.yaml` per ADR-0002, generated types, schema tests (approve-on-expiry rejected: AC5.3). (S)
- [ ] T1.3 [P] `apps/server`: Fastify app factory, `/healthz`, config loader that refuses unset secret references. (S)
- [ ] T1.4 Route-auth enumeration test: every route declares `config.auth`; test fails on a route without it, red-proved (AC3.4). (S, O review)
- [ ] T1.5 [P] `apps/inbox` and `packages/n8n-nodes-mantle` stubs that build and test. (S)
- [ ] T1.6 LICENSE (AGPL-3.0), `ee/LICENSE`, lint rule: community code may not import from `ee/` (constitution VIII.1), red-proved. (S)

## Slice 2: Store and audit
- [ ] T2.1 Migrations and roles (owner, app); request, audit, outbox, verdict tables. (O)
- [ ] T2.2 Audit append with advisory lock, hash chain, Ed25519, key_id (AC6.1). (O)
- [ ] T2.3 INSERT-only proof test (AC6.2); verifier detects modify, reorder, truncate (AC6.1a). (O)
- [ ] T2.4 Signing key loaded by secret reference from outside the database volume (AC6.3). (O)
- [ ] T2.5 Audit query by person, source system, outcome and date range, CLI and admin API (AC6.4). (S)

## Slice 3: Ingest
- [ ] T3.1 Integration keys: hashed, shown once, never listed (AC1.6). (S)
- [ ] T3.2 `POST /v1/requests` with validation, idempotency (AC1.1, AC1.2), allowlist (AC1.4). (S)
- [ ] T3.3 Rate limits per key (per-IP limit done, `src/http/rate-limit.ts`; give keys their own store), body cap, sampled auth-failure audit (AC1.3, AC1.5). (S)
- [ ] T3.4 Read and cancel endpoints. (S)
- [ ] T3.5 Trusted proxy setting: specific addresses only, never `true`. Needed before running behind a reverse proxy, where all clients would otherwise share one IP limit (AC1.5, AC3.2). (O)

## Slice 4: Decide
- [ ] T4.1 OIDC code flow + PKCE, sessions, IdP re-validation (AC3.1, AC3.1a). (O)
- [ ] T4.2 CSRF and Origin checks (AC3.1b). (O)
- [ ] T4.3 Decision API with compare-and-set, trusted-proxy IP (AC3.2, AC3.3). (S, O review)
- [ ] T4.4 Verdict store and JSONL export (AC7.1, AC7.2). (S)

## Slice 5: Callback
- [ ] T5.1 Outbox dispatcher with backoff, audit per attempt (AC4.1, AC4.3). (S)
- [ ] T5.2 Standard Webhooks signing verified by an independent implementation (AC4.2). (O)
- [ ] T5.3 Send-time SSRF checks, timeouts, caps; `receiver_gone` (AC4.3a, AC4.3b). (O)
- [ ] T5.4 Resume URL encryption and no-leak test (AC4.4). (O)

## Slice 6: Policies and expiry
- [ ] T6.1 Policy table and sweeper; `timed_out` outcomes (AC2.3, AC5.1, AC5.2). (S)

## Slice 7: Push and PWA
- [ ] T7.1 VAPID, subscription allowlist and lifecycle (AC2.5). (O)
- [ ] T7.2 Pointer-only payloads, canary test, coalescing (AC2.2, AC2.4, AC2.6). (S)
- [ ] T7.3 Inbox UI: login, list, detail, approve/reject, install guide. (S)

## Slice 8: n8n node and pilot
- [ ] T8.1 Spike: node-native waiting vs documented Wait node pattern. (S)
- [ ] T8.2 Node with backstop and cancel, signed-resume-URL test (AC8.1). (S)
- [ ] T8.3 E2E with n8n container; SIEM v2 pilot and latency record (AC2.1, AC8.2). (S)

## Slice 9: Release hardening
- [ ] T9.1 Hardened Compose file and image. (S)
- [ ] T9.2 Keys runbook, rotation test, retention redaction (AC9.1, AC9.2). (O)
- [ ] T9.3 Backup and restore test including keys. (S)
- [ ] T9.4 Opus adversarial security review; findings closed or accepted. (O)

Coverage check: every AC in spec.md appears above at least once.
