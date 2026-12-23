#!/usr/bin/env bash
# Unit cases for weaken_fields in apply-repo-settings.sh (no network, no gh).
# Run: bash tools/repo-hardening/tests/weaken-fields.sh
set -euo pipefail
here=$(cd "$(dirname "$0")/.." && pwd)
# Load only the weaken_fields function from the script.
eval "$(awk '/^weaken_fields\(\) \{/{p=1} p{print} p&&/^\}$/{exit}' "$here/apply-repo-settings.sh")"
fail=0
check() { # NAME LIVE DESIRED EXPECTED_JSON
  local got; got=$(weaken_fields "$2" "$3")
  if [ "$got" = "$4" ]; then echo "ok   $1"; else echo "FAIL $1: got $got, want $4"; fail=1; fi
}
D='{"target":"branch","enforcement":"active","rules":[{"type":"pull_request","parameters":{"required_approving_review_count":1}}]}'
# GitHub now returns default-valued nested objects on read-back; they are not a set parameter.
check "default dismissal_restriction is not a weakening" \
  '{"target":"branch","enforcement":"active","rules":[{"type":"pull_request","parameters":{"required_approving_review_count":1,"required_reviewers":[],"dismissal_restriction":{"enabled":false,"allowed_actors":[]}}}]}' \
  "$D" '[]'
# A dismissal restriction that is really on must still be reported when the template drops it.
check "enabled dismissal_restriction dropped is a weakening" \
  '{"target":"branch","enforcement":"active","rules":[{"type":"pull_request","parameters":{"required_approving_review_count":1,"dismissal_restriction":{"enabled":true,"allowed_actors":[]}}}]}' \
  "$D" '["pull_request.dismissal_restriction (parameter dropped)"]'
check "restriction with actors dropped is a weakening" \
  '{"target":"branch","enforcement":"active","rules":[{"type":"pull_request","parameters":{"required_approving_review_count":1,"dismissal_restriction":{"enabled":false,"allowed_actors":[{"actor_id":1}]}}}]}' \
  "$D" '["pull_request.dismissal_restriction (parameter dropped)"]'
check "fewer approvals is still a weakening" \
  '{"target":"branch","enforcement":"active","rules":[{"type":"pull_request","parameters":{"required_approving_review_count":2}}]}' \
  "$D" '["pull_request.required_approving_review_count"]'
check "set scalar parameter dropped is still a weakening" \
  '{"target":"branch","enforcement":"active","rules":[{"type":"pull_request","parameters":{"required_approving_review_count":1,"some_new_flag":true}}]}' \
  "$D" '["pull_request.some_new_flag (parameter dropped)"]'
P='{"target":"branch","enforcement":"active","rules":[{"type":"pull_request","parameters":{"required_approving_review_count":1,'
check "array of default objects dropped is still a weakening (arrays are not recursed)" \
  "$P"'"x":[{"enabled":false}]}}]}' "$D" '["pull_request.x (parameter dropped)"]'
check "deep true leaf dropped is a weakening" \
  "$P"'"x":{"a":{"b":true}}}}]}' "$D" '["pull_request.x (parameter dropped)"]'
check "deep all-false object dropped is not a weakening" \
  "$P"'"x":{"a":{"b":false}}}}]}' "$D" '[]'
check "empty object dropped is not a weakening" "$P"'"x":{}}}]}' "$D" '[]'
check "scalar false and 0 dropped are not a weakening" "$P"'"x":false,"y":0}}]}' "$D" '[]'
check "dropped set parameter on another rule type is a weakening" \
  '{"target":"branch","enforcement":"active","rules":[{"type":"required_status_checks","parameters":{"required_status_checks":[],"z":{"enabled":true}}}]}' \
  '{"target":"branch","enforcement":"active","rules":[{"type":"required_status_checks","parameters":{"required_status_checks":[]}}]}' \
  '["required_status_checks.z (parameter dropped)"]'
exit $fail
