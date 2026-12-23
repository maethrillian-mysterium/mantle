# Security policy

Mantle handles approval decisions and may carry sensitive alert data, so security reports are welcome and taken
seriously.

## Supported versions

Mantle is pre-alpha. Only the latest commit on `main` receives fixes until v1.0, when a supported-versions table
will be published here.

## Reporting a vulnerability

Use **Security > Report a vulnerability** on this repository (GitHub private vulnerability reporting). Only the
maintainers see the report. That is the only intake; there is no personal contact address. Do not report a
vulnerability in a public issue, pull request or discussion.

Include the affected component, steps to reproduce, impact, and any suggested fix. Never include real credentials,
resume URLs, API keys or alert payloads; redact them.

## What to expect

- Acknowledgement within 7 days, and a triage verdict within 14 days.
- Fixes ship through the normal pull-request flow (squash merge, required `ci-gate` check, owner review) and are
  credited in the release notes unless you ask otherwise.
- Coordinated disclosure: please allow up to 90 days for a fix before public disclosure. Fixed vulnerabilities are
  published as GitHub Security Advisories on this repository.

## Maintainers with access to sensitive resources

- [ranklancer](https://github.com/ranklancer): owner; repository admin, release tags, security advisories.

## Scope

The server, inbox PWA, contract, n8n node, CI workflows, the repository-settings kit and dependency configuration in
this repository. The security principles that bind the code are in `.specify/memory/constitution.md` (sections I to IV).

## If a secret reaches GitHub

Treat it as compromised: rotate it first, then clean up. A squash merge does not remove it, because earlier PR
commits stay reachable under `refs/pull/N/head`.
