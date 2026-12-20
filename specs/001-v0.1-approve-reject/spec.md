# Spec 001: v0.1 approve/reject for n8n with PWA push

- Status: DRAFT for owner approval (gate: specify)
- Date: 2026-12-20
- Depends on: constitution v0.1, ADR-0001, ADR-0002
- Pilot workflow: n8n "SIEM v2 triage" in shadow mode

## Goal

An n8n workflow asks Mantle for a yes/no decision; the owner gets a push on their phone, taps approve or reject in the PWA after SSO login, and the workflow resumes with the outcome. Every step is in the audit trail, and the agent's verdict is stored next to the human decision.

## Out of scope for v0.1

Escalation to other people, edit payload, choices and free-text (spec 002); audit explorer UI and export (v0.2); SIEM stream, SAML, SCIM, Slack/Teams, Zapier/Workato (v0.3); teams, quorum, multi-tenant (v1.0).

## User stories and acceptance criteria

### US1: Workflow requests a decision
- AC1.1 GIVEN a valid integration key WHEN the n8n node posts a request THEN Mantle returns 201 with a `request_id` within 300 ms p95.
- AC1.2 GIVEN the same `Idempotency-Key` twice THEN one request exists and both calls return the same body.
- AC1.3 GIVEN a missing, wrong or revoked key THEN 401; auth failures are counted per key prefix and IP and audited as sampled summary events, never one row per hit, and never with the payload.
- AC1.4 GIVEN a callback URL whose scheme, host or port is not on the integration allowlist THEN 422; the request is not stored and the rejection is audited without its payload.
- AC1.5 GIVEN a key that exceeds its rate limit (default 60 requests/min) or a body over 64 KB THEN 429 or 413, and no notification is sent.
- AC1.6 Integration API keys are stored hashed, shown once at creation, and never returned by any read or list API (asserted by test).

### US2: Approver is notified without leaking data
- AC2.1 WHEN a request is created THEN Mantle hands a Web Push to the push service (HTTP 201) for each subscribed device within 1 s p95 (measured in CI against a stub), and the notification shows on the owner's phone within 5 s p95 (measured on the homelab).
- AC2.2 The push payload contains only count, severity and source name; a canary test plants a secret in `context.fields` and asserts it never appears in push payloads, logs or audit entries.
- AC2.3 Re-push reminders and expiry follow the policy table below. Escalation to a second approver is deferred to the team edition; in v0.1 the escalation step is a high-urgency re-push.

| Policy | Re-push reminder | Urgent re-push | Expire after | On expiry |
|---|---|---|---|---|
| critical | 5 min | 15 min | 30 min | reject |
| high | 10 min | 30 min | 60 min | reject |
| medium | 30 min | 60 min | 4 h | reject |
| low | none | none | 24 h | reject |
| shadow-vote | none | none | 24 h | expire_no_decision |

- AC2.4 Notifications are coalesced: at most one push per device per 30 s, summarising the pending count.
- AC2.5 Push subscriptions are accepted only for allowlisted push-service hosts (Apple, Google FCM, Mozilla, Microsoft WNS), bound to the user's `sub`, capped at 5 per user, deleted on a 404 or 410 from the push service, and removed at logout. Every push shows a visible notification (iOS revokes subscriptions otherwise). iOS requires 16.4 or later with the PWA installed to the home screen and permission granted from a tap.
- AC2.6 Notification action buttons only open the inbox; they never record a decision.

### US3: Approver decides
- AC3.1 GIVEN no session WHEN the inbox opens THEN the user is sent to OIDC login (Authentik in the pilot) using the authorization code flow with PKCE, validating `state`, `nonce` and `iss`; no request data is served before login.
- AC3.1a Sessions use a `__Host-` cookie with `HttpOnly; Secure; SameSite=Strict`, an 8 h absolute and 30 min idle lifetime, and are re-validated with the IdP at least every 15 min so a disabled Authentik user loses access.
- AC3.1b Every state-changing request requires a CSRF token and a matching `Origin` header.
- AC3.2 GIVEN an authenticated approver WHEN they approve or reject THEN the decision records their `sub`, email, session id, client IP, time and optional rationale. Client IP is taken from `X-Forwarded-For` only when the request comes from a configured trusted proxy.
- AC3.3 GIVEN two decisions on one request (double tap, two devices), or a decision racing the expiry timer or a cancel, THEN exactly one wins through the same compare-and-set; the loser gets 409 with the stored outcome.
- AC3.4 Every HTTP route declares its auth requirement; a test enumerates the route table and fails on any route without one.

### US4: Workflow resumes
- AC4.1 WHEN a decision is recorded THEN the callback is written to the outbox in the same transaction and delivered within 2 s p95.
- AC4.2 Callbacks carry Standard Webhooks headers; a test verifies the signature with an independent implementation and rejects a tampered body and a stale timestamp.
- AC4.3 GIVEN the receiver is down THEN delivery retries with backoff, each attempt is audited, and after 24 h the request is `callback_failed` and an alert fires.
- AC4.3a GIVEN the receiver answers 404 or 410 THEN delivery stops at once, the request ends as `receiver_gone`, and an alert fires.
- AC4.3b Callback delivery re-checks the allowlist against the resolved IP at send time, follows no redirects, and enforces a 5 s connect timeout, 10 s read timeout and 64 KB response cap (each red-proved by test).
- AC4.4 Resume URLs are encrypted at rest; a test asserts they appear in no log line, API response or audit entry.

### US5: Expiry is never a fake human
- AC5.1 WHEN a `shadow-vote` request expires THEN the callback outcome is `timed_out` with `expiry_action: expire_no_decision`, and the verdict store records no human verdict.
- AC5.2 WHEN an action request expires THEN the outcome is `timed_out` with `expiry_action: reject`.
- AC5.3 No configuration path produces approve-on-expiry; a test asserts the policy schema rejects it.

### US6: Decision audit trail
- AC6.1 Each lifecycle event writes an audit entry with `prev_hash`, entry hash, `key_id` and Ed25519 signature; appends are serialized with a Postgres advisory lock; a verifier detects any modified or reordered row.
- AC6.1a Every hour and at shutdown Mantle writes a signed checkpoint (head hash, entry count, time) to a location outside the database volume; the verifier detects truncation against the latest checkpoint.
- AC6.2 The application database role cannot UPDATE or DELETE audit rows (proved by a test that tries).
- AC6.3 The signing key is loaded from a secret reference outside the database volume.
- AC6.4 A CLI/API query returns decisions filtered by person, source system, outcome and date range.

### US7: Verdict store
- AC7.1 GIVEN a request with `agent_verdict` WHEN a human decides THEN a verdict record stores agent label, confidence, rationale, trace id, human decision, rationale, decider, latency and derived agreement.
- AC7.2 A JSONL export of verdict records is available to admins. It excludes sensitive context fields unless the admin opts in for that export, and the export itself is audited.

### US8: Pilot
- AC8.1 The n8n community node "Send and Wait for Approval" posts the request and puts the execution into n8n's own waiting state (no separate Wait node needed), with a backstop limit 10 % longer than the policy expiry. When the backstop fires it calls `POST /cancel`. It outputs one branch per outcome. The minimum supported n8n version is one that signs resume URLs, and a test proves an unsigned resume call is refused.
- AC8.2 SIEM v2 shadow workflow runs end to end on the homelab with the owner's phone (PWA installed to home screen).

### US9: Keys and data lifecycle
- AC9.1 Keys (VAPID, integration HMAC secrets, audit signing key, field-encryption key, OIDC client secret, session secret) are loaded from secret references, each with a key id, and a documented rotation procedure that is tested for the audit and field-encryption keys.
- AC9.2 Sensitive context fields are redacted after the retention period (default 30 days) while the audit entry and verdict record remain.

## Non-functional

- Deployment: one container plus Postgres via hardened Compose (non-root, read-only rootfs, dropped capabilities, healthcheck, resource limits, no secrets in the file).
- CI gates: unit, integration (real Postgres), end-to-end (n8n in a container), type check, lint, gitleaks over the PR range, OSV/npm audit, SBOM, signed commits.
- Security review: Opus adversarial review of auth, sessions, callbacks, push, crypto and audit before v0.1 tag. Audit threat model: tamper-evident against an attacker with database access only, not against full host compromise; findings closed or accepted by the owner.

## Definition of done

All acceptance criteria have passing automated tests linked from the PR; latency targets measured on the homelab and recorded; Opus review complete; runbook plus a backup and restore test that restores keys and proves encrypted fields and the audit chain verify afterwards; owner merges.

## Open questions

1. Which approver devices: phone only, or phone plus desktop browser? (Default: both.)
2. Mantle's homelab hostname and whether it sits behind the existing reverse proxy and Authentik forward auth or uses its own OIDC client. (Default: own OIDC client, reverse proxy for TLS only.)
