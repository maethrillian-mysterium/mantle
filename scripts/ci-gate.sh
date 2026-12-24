#!/usr/bin/env bash
# ci-gate.sh: the decision of the `ci-gate` job in .github/workflows/ci.yml, as a script so it can be tested.
# Adapted from ranklancer/catalog scripts/ci-gate.sh. Reads the results of the needed jobs from the environment and
# exits 0 only when the change may merge.
#
#   EVENT_NAME        github.event_name
#   R_CHANGES         needs.changes.result
#   DOCS_ONLY         needs.changes.outputs.docs_only
#   R_DEPS            needs.deps.result          (may be skipped, but only for a docs-only PR)
#   R_NODE            needs.node.result          (may be skipped, but only for a docs-only PR)
#   R_SUPPLY          needs.supply.result        (always runs: must be success)
#   R_COMMIT_EMAILS   needs.commit-emails.result (always runs: must be success)
#
# Fail closed: a missing or unknown value is a failure. `skipped` is accepted only for the jobs listed as
# may_skip_when_docs_only, and only when changes succeeded and DOCS_ONLY is exactly "true".
# When a new job joins ci-gate's `needs` (for example the build thread's `node` job), add its R_* variable to the
# workflow and a line below, in the same PR.
set -uo pipefail

fail=0
note() { echo "ci-gate: $*"; }
need_success() { # NAME RESULT
  if [ "$2" != success ]; then note "$1 is '${2:-<unset>}', must be success"; fail=1; fi
}
may_skip_when_docs_only() { # NAME RESULT
  case "$2" in
    success) ;;
    skipped)
      if [ "${R_CHANGES:-}" = success ] && [ "${DOCS_ONLY:-}" = true ]; then
        note "$1 skipped: docs-only change"
      else
        note "$1 skipped but this is not a docs-only change"; fail=1
      fi
      ;;
    *) note "$1 is '${2:-<unset>}', must be success"; fail=1 ;;
  esac
}

case "${EVENT_NAME:-}" in
  push)
    need_success supply "${R_SUPPLY:-}"
    need_success commit-emails "${R_COMMIT_EMAILS:-}"
    ;;
  pull_request)
    need_success changes "${R_CHANGES:-}"
    need_success supply "${R_SUPPLY:-}"
    need_success commit-emails "${R_COMMIT_EMAILS:-}"
    may_skip_when_docs_only deps "${R_DEPS:-}"
    may_skip_when_docs_only node "${R_NODE:-}"
    ;;
  *) note "unknown event '${EVENT_NAME:-<unset>}'"; fail=1 ;;
esac

if [ "$fail" -ne 0 ]; then note "FAIL"; exit 1; fi
note "ok"
