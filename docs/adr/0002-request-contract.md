# ADR-0002: Approval request and callback contract (v1)

- Status: Proposed, pending owner approval
- Date: 2026-12-20

## Context

Every platform (n8n now; Zapier, Workato, SDKs later) must speak one contract so that the inbox, policy engine, audit trail and verdict store never special-case a platform. There is no settled standard for agent approvals (the IETF CHEQ draft expired), so Mantle defines its own, borrowing from CloudEvents (envelope fields) and the [Standard Webhooks spec](https://github.com/standard-webhooks/standard-webhooks/blob/main/spec/standard-webhooks.md) (callback signing).

## Decision

### Create: `POST /v1/requests`

Auth: `Authorization: Bearer <integration API key>` (scoped to one source; stored hashed). Idempotent on `Idempotency-Key` header, scoped per integration (24 h window). A replay with the same body returns the original response; the same key with a different body returns 422.

```json
{
  "spec_version": "1",
  "type": "approval.binary",
  "source": { "platform": "n8n", "workflow_id": "siem-v2-triage", "workflow_name": "SIEM v2 triage", "execution_id": "48213" },
  "title": "Push verdict: benign (alert 9931)",
  "summary": "Agent marked impossible-travel alert benign: VPN egress.",
  "severity": "high",
  "policy": "shadow-vote",
  "context": { "sensitive": true, "fields": { "user": "...", "src_ip": "..." } },
  "agent_verdict": { "label": "benign", "confidence": 0.82, "rationale": "...", "trace_id": "..." },
  "callback": { "url": "https://n8n.example/webhook-waiting/48213?signature=...", "auth": { "mode": "header", "secret_ref": "n8n-wait-header" } },
  "expires_at": null
}
```

- `type`: `approval.binary` in v1. Later additive types: `approval.edit`, `approval.choice`, `feedback.freeform`, each with its own response schema.
- `severity`: `critical | high | medium | low`; selects the default policy when `policy` is absent.
- `policy`: named policy (reminder, escalation, expiry, expiry action). Expiry action is `reject` or `expire_no_decision`; never `approve`.
- `context.fields`: display data. When `sensitive` is true, each field is encrypted at rest and never leaves Mantle except to an authenticated inbox session.
- `agent_verdict`: optional; when present it is copied to the verdict store.
- `callback.url`: must match the integration's allowlisted scheme, host and port; stored encrypted; never logged or returned by any read API. The check is repeated at send time against the resolved IP (no DNS rebinding), redirects are never followed, and each attempt has connect and read timeouts and a response size cap.
- `secret_ref` names a stored secret, never a value, and resolves only within the calling integration.
- n8n: the Wait node's resume URL is a credential. Mantle requires an n8n version that signs resume URLs (`?signature=`), and prefers Wait node JWT auth with a short-lived token per callback plus an IP allowlist of Mantle's address over a static header.

Response `201`: `{ "request_id": "req_...", "status": "pending", "expires_at": "..." }`.

### Callback to the platform

Mantle POSTs exactly one outcome per request, retried with exponential backoff (max 24 h) from a transactional outbox:

```json
{ "request_id": "req_...", "outcome": "approved", "decided_by": { "sub": "...", "name": "..." },
  "decided_at": "2026-12-20T05:40:00Z", "rationale": null, "spec_version": "1" }
```

- `outcome`: `approved | rejected | timed_out | cancelled`. `timed_out` carries `"expiry_action": "reject" | "expire_no_decision"` so the workflow can branch without guessing.
- Headers: `webhook-id` (stable across retries), `webhook-timestamp`, `webhook-signature` (`v1,` HMAC-SHA256 now; `v1a` Ed25519 later), plus the configured auth header for the n8n Wait node.
- Receivers dedupe on `webhook-id`; Mantle treats any 2xx as delivered and records every attempt in the audit trail.
- 404 or 410 from the receiver is terminal: the request ends as `receiver_gone` (for n8n, the execution already moved on, for example because its backstop timer fired), it is audited, and an alert fires. Other failures retry.
- The n8n node calls `POST /cancel` when its own backstop fires, so Mantle and n8n agree on the outcome.
- Callback bodies carry the decider's `sub` and display name only; email is omitted unless the integration opts in, to keep personal data out of n8n execution history.

### Read and cancel

- `GET /v1/requests/{id}` (API key, same source only): status and outcome; never the callback URL or sensitive fields.
- Rate limits per key and per IP, and a request body cap (64 KB in v1), apply to every route.
- `POST /v1/requests/{id}/cancel` (API key): ends a pending request with `cancelled`.

## Consequences

- Platforms that cannot verify HMAC (n8n Wait node) rely on Wait node auth plus the signed resume URL; HMAC is still sent for receivers that can verify.
- Workflows should send minimal context or references and prune n8n execution data, because n8n keeps its own copy of what it sends.
- Additive types keep v1 clients working; a breaking change means `spec_version: "2"` and a new path prefix.
- The contract lives in `packages/contract/openapi.yaml`; server, node and SDK types are generated from it.
