# ee/ — Mantle Enterprise

Code in this directory is commercial and is **not** covered by the repository's AGPL-3.0 license (see `ee/LICENSE`).

Boundary rules (constitution VIII):

- Community code (`apps/`, `packages/`) is AGPL-3.0 and must never import from `ee/`. ESLint enforces this (`no-restricted-imports`, with a red-proof fixture test).
- `ee/` may depend on community code, never the reverse.
- Editions are gated by organizational scale (teams, tenants, fine-grained RBAC, cross-division reporting), never by core function or safety. SSO, SCIM, audit search/export and SIEM streaming stay in the community edition.

`ee/` is empty in v0.1.
