#!/usr/bin/env bash
# Read-only check of a public repository against the release baseline in docs/going-public.md. It changes nothing.
# Usage: check.sh [OWNER/REPO]   (default maethrillian-mysterium/mantle). Run it as a repository admin.
# Exit 0 only when every row passes. UNKNOWN (the token cannot read a setting) counts as a failure, never as a pass.
set -uo pipefail
REPO=${1:-maethrillian-mysterium/mantle}
bad=0

row() { # STATUS NAME DETAIL
  printf '%-8s %-44s %s\n' "$1" "$2" "$3"
  [ "$1" = PASS ] || bad=$((bad + 1))
}

# api NAME PATH JQ: JQ must print exactly "ok"; anything else it prints is the reason for the failure.
api() {
  local body got
  if ! body=$(gh api "$2" 2> /dev/null); then
    row UNKNOWN "$1" "cannot read $2"
  elif ! got=$(jq -r "$3" <<< "$body" 2> /dev/null) || [ -z "$got" ]; then
    row UNKNOWN "$1" "unexpected answer from $2"
  elif [ "$got" = ok ]; then
    row PASS "$1" ""
  else
    row FAIL "$1" "$got"
  fi
}

R=repos/$REPO
command -v jq > /dev/null || { echo "jq is required" >&2; exit 2; }
command -v gh > /dev/null || { echo "gh is required" >&2; exit 2; }
echo "Public release check: $REPO"

for f in README.md LICENSE SECURITY.md CONTRIBUTING.md CODE_OF_CONDUCT.md .github/CODEOWNERS; do
  api "file $f on main" "$R/contents/$f?ref=main" 'if .size > 0 then "ok" else "empty" end'
done

api "repository is public" "$R" 'if .private == false then "ok" else "not public" end'
api "secret scanning" "$R" '.security_and_analysis.secret_scanning.status | if . == "enabled" then "ok" else . // empty end'
api "secret scanning push protection" "$R" '.security_and_analysis.secret_scanning_push_protection.status | if . == "enabled" then "ok" else . // empty end'
api "no open secret alerts" "$R/secret-scanning/alerts?state=open&per_page=1" 'if type != "array" then empty elif length == 0 then "ok" else "open alerts" end'
api "private vulnerability reporting" "$R/private-vulnerability-reporting" 'if .enabled then "ok" else "off" end'
api "no open high or critical Dependabot alerts" "$R/dependabot/alerts?state=open&severity=high,critical&per_page=100" 'if type != "array" then empty elif length == 0 then "ok" else "\(length) open" end'
api "Dependabot security updates" "$R/automated-security-fixes" 'if .enabled and (.paused | not) then "ok" else "off or paused" end'

api "main: PR, code owner and ci-gate required" "$R/rules/branches/main" '
  (map(.type)) as $t
  | (["deletion","non_fast_forward","required_linear_history","pull_request","required_status_checks"] - $t) as $missing
  | [.[] | select(.type == "pull_request") | .parameters] as $pr
  | [.[] | select(.type == "required_status_checks") | .parameters] as $checks
  | if ($missing | length) > 0 then "missing: \($missing | join(", "))"
    elif ([$pr[] | select(.required_approving_review_count >= 1 and .require_code_owner_review)] | length) == 0 then "no code-owner approval"
    elif any($pr[]; .dismiss_stale_reviews_on_push) | not then "stale approvals are kept"
    elif any($pr[]; .required_review_thread_resolution) | not then "open conversations can merge"
    elif any($pr[]; .allowed_merge_methods == ["squash"]) | not then "not squash only"
    elif any($checks[]; .required_status_checks[] | .context == "ci-gate" and .integration_id == 15368) | not then "ci-gate from GitHub Actions not required"
    elif any($checks[]; .strict_required_status_checks_policy) | not then "stale branches can merge"
    else "ok" end'

# Bypass lists are only in each ruleset's detail, and GitHub leaves them out for a caller who may not see them.
rulesets='[]'
if ids=$(gh api "$R/rulesets?per_page=100" 2> /dev/null | jq -er 'if length >= 100 then error("more than one page") else [.[] | select(.enforcement == "active") | .id] | join(" ") end' 2> /dev/null); then
  for id in $ids; do
    one=$(gh api "$R/rulesets/$id" 2> /dev/null) && rulesets=$(jq -c --argjson one "$one" '. + [$one]' <<< "$rulesets") || { rulesets=""; break; }
  done
else
  rulesets=""
fi
rules() { # NAME JQ (input: every active ruleset, with details)
  local got
  if [ -z "$rulesets" ] || [ "$(jq 'all(.[]; has("bypass_actors"))' <<< "$rulesets")" != true ]; then
    row UNKNOWN "$1" "cannot read the rulesets or their bypass lists"
  elif got=$(jq -r "$2" <<< "$rulesets") && [ "$got" = ok ]; then row PASS "$1" ""
  else row FAIL "$1" "${got:-unexpected answer}"; fi
}
rules "main: nobody can bypass the rules" '
  [.[] | select(.target == "branch" and any(.rules[]; .type | IN("pull_request", "required_status_checks", "required_linear_history", "deletion", "non_fast_forward")))]
  | if length == 0 then "no branch ruleset" elif all(.[]; .bypass_actors == []) then "ok" else "bypass list is not empty" end'
# Only admins (repository role 5, organization admins) may create a v* tag, so every creation rule must let them through.
# Nobody may move or delete one: a single ruleset without a bypass is enough, because rulesets add up.
rules "v* tags: admin-only, never moved or deleted" '
  [.[] | select(.target == "tag" and (.conditions.ref_name | (.include | any(. == "refs/tags/v*" or . == "~ALL")) and .exclude == []))] as $t
  | def held($type; ok): any($t[]; any(.rules[]; .type == $type) and (.bypass_actors | ok));
    def admin: (.actor_type == "RepositoryRole" and .actor_id == 5) or .actor_type == "OrganizationAdmin";
  [if [$t[] | select(any(.rules[]; .type == "creation")) | .bypass_actors] | length > 0 and all(.[]; length > 0 and all(.[]; admin)) then empty else "creation" end, if held("update"; . == []) then empty else "update" end, if held("non_fast_forward"; . == []) then empty else "force push" end, if held("deletion"; . == []) then empty else "deletion" end]
  | if length == 0 then "ok" else "not restricted: \(join(", "))" end'

api "releases are immutable" "$R/immutable-releases" 'if .enabled then "ok" else "off" end'
api "Actions: allowlist and SHA pinning" "$R/actions/permissions" 'if .enabled != true then "Actions disabled" elif .allowed_actions != "selected" then "allowed_actions: \(.allowed_actions)" elif .sha_pinning_required then "ok" else "SHA pinning off" end'
api "Actions: only GitHub and Scorecard actions" "$R/actions/permissions/selected-actions" '(.patterns_allowed - ["ossf/scorecard-action@*"]) as $extra | if .verified_allowed != false then "verified_allowed: \(.verified_allowed)" elif .github_owned_allowed != true then "GitHub actions not allowed" elif ($extra | length) > 0 then "also allowed: \($extra | join(", "))" else "ok" end'
api "Actions: read-only token, no PR approval" "$R/actions/permissions/workflow" 'if .default_workflow_permissions == "read" and .can_approve_pull_request_reviews == false then "ok" else "too broad" end'
api "Actions: outside contributors need approval" "$R/actions/permissions/fork-pr-contributor-approval" 'if .approval_policy == "all_external_contributors" then "ok" else .approval_policy // empty end'
api "no repository self-hosted runners" "$R/actions/runners" 'if .total_count == 0 then "ok" else "\(.total_count) registered" end'

api "CI green on main" "$R/commits/main/check-runs?check_name=ci-gate&filter=latest" '[.check_runs[] | select(.app.slug == "github-actions") | .conclusion] | if length == 0 then "no ci-gate run" elif all(. == "success") then "ok" else "not green" end'
HEAD_SHA=$(gh api "$R/commits/main" 2> /dev/null | jq -r '.sha // empty' 2> /dev/null)
export HEAD_SHA
api "CodeQL has analysed the head of main" "$R/code-scanning/analyses?ref=refs/heads/main&tool_name=CodeQL&per_page=100" '
  [.[] | select(.commit_sha == env.HEAD_SHA and .error == "") | .category] as $done
  | (["/language:actions", "/language:javascript-typescript"] - $done) as $missing
  | if ($missing | length) == 0 then "ok" else "missing: \($missing | join(", "))" end'
for s in critical high; do
  api "no open $s code scanning alerts" "$R/code-scanning/alerts?state=open&severity=$s&ref=refs/heads/main&per_page=100" 'if type != "array" then empty elif length == 0 then "ok" else "\(length) open" end'
done
api "Scorecard ran on the head of main" "$R/actions/workflows/scorecard.yml/runs?branch=main&per_page=1" '
  .workflow_runs[0] | if .conclusion != "success" then .conclusion // "no completed run" elif .head_sha != env.HEAD_SHA then "older commit" else "ok" end'

echo
echo "Check by eye: push protection bypass is limited to named roles and malware alerts are on (Settings > Advanced"
echo "Security); no open generic secret alerts (Security > Secret scanning > Generic); no organization runners shared here."
if [ "$bad" -gt 0 ]; then echo "RESULT: NOT READY ($bad rows)"; exit 1; fi
echo "RESULT: READY"
