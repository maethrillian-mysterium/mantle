# Mantle constitution

Status: DRAFT for owner approval (gate: constitution). Version 0.1, 2026-12-20.

Mantle is a vendor-neutral human-in-the-loop approval layer for automation platforms and AI agents. A machine asks; a human decides; Mantle proves who decided what. These principles bind every spec, plan, task and review. A change to this file needs the owner's approval in a PR.

## I. Fail closed, and never fake a human

1. An approval that is not explicitly granted by an authenticated human is not granted.
2. Expiry is its own outcome (`timed_out`). It is never recorded as a human approve or reject. Policies may map expiry to `reject` or `expire_no_decision`. `approve`-on-expiry is not offered.
3. Decisions are one-shot: the first valid event wins (compare-and-set), whether a human decision, an expiry or a cancel; repeats return the stored result.
4. An approval only counts once the asking workflow has received it. A callback the receiver can no longer accept ends as `receiver_gone`, never as a silent success.
5. Requesters cannot flood approvers: every integration is rate-limited and notifications are coalesced, because approval fatigue is an attack.

## II. Identity is proven, never asserted

1. Every human action is tied to an SSO identity (OIDC in v0.1; SAML and SCIM later). No endpoint accepts a typed name as the decider.
2. Every machine caller authenticates with a scoped, hashed API key. Every route has an explicit auth dependency; a test enumerates routes and fails if one lacks it.
3. Single sign-on and SCIM provisioning are free in every edition. No SSO tax.

## III. The audit trail is the product

1. Every request, notification, escalation, decision, expiry and callback writes an append-only, hash-chained audit entry: who, what system and workflow, which action, which outcome, why, when, from which session.
2. Audit rows cannot be updated or deleted by the application role. The signing key lives apart from the data.
3. Tamper evidence is stated honestly: the chain plus off-box signed checkpoints detect changes, reordering and truncation by anyone without the signing key. It does not protect against full host compromise.
4. Audit search, export and SIEM streaming are free in every edition. Safety features are never paywalled.

## IV. Secrets and sensitive data stay put

1. Push notifications carry pointers only, never alert or payload content.
2. Resume URLs, callback secrets and API keys are encrypted or hashed at rest and never logged, returned by list APIs, or pushed.
3. Sensitive payload fields are encrypted at the field level, redacted after their retention period, and excluded from every export unless an admin opts in per export.
4. Mantle only calls out to allowlisted destinations (callback hosts and ports, Web Push services), checked again at send time, with no redirects followed. Callbacks are signed per the Standard Webhooks spec.
5. Every key has a home, a key id and a rotation procedure, and backups include what is needed to restore them.
6. No secret value appears in a command line, compose file, log, test fixture or chat. Secrets are referenced, not pasted.

## V. Verdicts are data

When a request carries an agent verdict, Mantle stores it next to the human decision with a trace id, so agreement can be measured. Eval datasets are exports of this record.

## VI. Contract first, platforms second

One versioned request/response contract (OpenAPI) is the source of truth. Platform adapters (n8n first) translate into it. Contract changes are additive within a major version.

## VII. Simple, tested, proven

1. Simplest design that fully solves the problem: one service, Postgres, no broker until measured need.
2. Test-first. Every acceptance criterion maps to at least one automated test. A security control is not done until a test shows it failing when broken (red-proof).
3. "Done" means verified against the spec's definition of done with evidence attached to the PR.

## VIII. Open core with a clean boundary

1. Community code is AGPL-3.0. Commercial code lives only under `/ee` under a separate license. Community code never imports from `/ee`.
2. Outside contributions require a signed CLA once the repo is public.
3. Editions are gated by organizational scale (teams, tenants, fine-grained RBAC, cross-division reporting), never by core function or safety.

## IX. How work moves (AI-SDLC)

1. Stages: constitution, specify, plan (ADR), tasks, implement, review, verify, release.
2. Owner gates: constitution, every spec, every ADR, and every merge.
3. Model tiers: Opus for security and architecture work and reviews; Sonnet for routine building and prose; Haiku for mechanical sweeps. A reviewer is never the author and never a weaker tier than the author.
4. Small changes skip straight to tasks; specs stay short enough to review in one sitting.
