#!/usr/bin/env bash
# apply-repo-settings.sh: idempotent settings-as-code for a GitHub repo.
# Needs only: bash (3.2+ ok), gh (logged in), jq.
#
# Usage: apply-repo-settings.sh OWNER/REPO [--apply] [--prune] [--config FILE]
#                                          [--required-checks "a,b,c"] [--require-signatures]
#                                          [--repo-dir DIR] [--allow-weaken]
# Desired state lives in catalog.settings.json (declarative). Flags only override it for one run.
# Default is dry-run: prints current values and the calls that would be made.
# review_profile in the config (solo | owner-review, default solo) sets the pull_request rule of main-protection.
# No-weaken guard: a PUT to an existing ruleset is refused (FAIL row "would weaken: <fields>", exit 1, nothing
# written) when the rendered ruleset is less strict than the live one, unless --allow-weaken is given.
# Exit 1 (with --apply) on any FAIL or DRIFT row. UNAVAILABLE is allowed only for non-critical
# items (secret scanning, push protection, advanced security, PVR, production reviewers).
# A critical control that is not in place is FAIL, even when the cause is the plan.
# Never prints tokens; secret/variable NAMES only (the API never returns values).
set -euo pipefail

KIT_DIR=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)

# Fallback only when no GitHub Actions check-run can be found to read the app id from.
# [PROVED] PR 1 check-runs on <owner>/catalog show app github-actions id 15368.
FALLBACK_ACTIONS_APP_ID=15368
RETRY_BASE=${RETRY_BASE:-1}

usage() {
  cat <<'USAGE'
Usage: apply-repo-settings.sh OWNER/REPO [--apply] [--prune] [--config FILE]
                              [--required-checks "a,b,c"] [--require-signatures]
                              [--repo-dir DIR] [--allow-weaken]

  (default)              dry-run: print current values and planned calls, change nothing
  --apply                perform the writes (each only when current != intended)
  --prune                remove live ruleset rules / environment deployment policies (branch AND tag)
                         that the config does not declare. Without it they are kept and reported as
                         DRIFT (exit 1). Never deletes a ruleset or an environment.
  --config FILE          settings file (default: catalog.settings.json next to this script)
  --required-checks LIST ADD these checks to the config's required_checks for this run (union, never
                         a replacement, so an override cannot weaken the gate)
  --require-signatures   override require_signatures=true for this run
  --repo-dir DIR         a clone of the TARGET repo: the commit-email preflight checks the git identity inside
                         it. Without it the in-repo identity row is MANUAL (never the cwd's repo).
  --allow-weaken         let a ruleset PUT make an existing live ruleset LESS strict (fewer approvals, no
                         code-owner review, fewer checks, weaker enforcement, more bypass, a rule removed).
                         Without it such a PUT is refused: FAIL row "would weaken: <fields>", exit 1.
USAGE
}

APPLY=0
PRUNE=0
OVERRIDE_CHECKS=""
HAVE_OVERRIDE=0
OVERRIDE_SIGS=0
ALLOW_WEAKEN=0
REPO_DIR_ARG=""
SETTINGS_FILE=${SETTINGS_FILE:-$KIT_DIR/catalog.settings.json}
REPO=""
while [ $# -gt 0 ]; do
  case "$1" in
    --apply) APPLY=1 ;;
    --prune) PRUNE=1 ;;
    --config)
      [ $# -ge 2 ] || { echo "--config needs a value" >&2; exit 2; }
      SETTINGS_FILE=$2; shift ;;
    --required-checks)
      [ $# -ge 2 ] || { echo "--required-checks needs a value" >&2; exit 2; }
      case "$2" in -*) echo "--required-checks needs a value, got option $2" >&2; exit 2 ;; esac
      OVERRIDE_CHECKS=$2; HAVE_OVERRIDE=1; shift ;;
    --require-signatures) OVERRIDE_SIGS=1 ;;
    --allow-weaken) ALLOW_WEAKEN=1 ;;
    --repo-dir)
      [ $# -ge 2 ] || { echo "--repo-dir needs a value" >&2; exit 2; }
      REPO_DIR_ARG=$2; shift ;;
    -h | --help) usage; exit 0 ;;
    -*) echo "unknown option: $1" >&2; usage >&2; exit 2 ;;
    *) if [ -z "$REPO" ]; then REPO=$1; else echo "unexpected argument: $1" >&2; exit 2; fi ;;
  esac
  shift
done
if ! printf '%s' "$REPO" | grep -Eq '^[A-Za-z0-9._-]+/[A-Za-z0-9._-]+$'; then
  echo "OWNER/REPO required" >&2; usage >&2; exit 2
fi
OWNER=${REPO%%/*}
NAME=${REPO##*/}

command -v jq > /dev/null || { echo "jq not found" >&2; exit 2; }
[ -f "$SETTINGS_FILE" ] || { echo "settings file not found: $SETTINGS_FILE" >&2; exit 2; }
CFG=$(jq -c . "$SETTINGS_FILE") || { echo "settings file is not valid JSON" >&2; exit 2; }
# shellcheck disable=SC2016
if ! printf '%s' "$CFG" | jq -e '
  (.description|type=="string") and (.topics|type=="array") and
  (.required_checks|type=="array") and (all(.required_checks[]; type=="string")) and
  (.strict|type=="boolean") and (.require_signatures|type=="boolean") and
  (.allowed_action_patterns|type=="array") and (.retention_days|type=="number") and
  (.environments|type=="object")' > /dev/null 2>&1; then
  echo "settings file $SETTINGS_FILE is missing keys or has wrong types" >&2; exit 2
fi
# Environment names become URL path segments: only [A-Za-z0-9._-]+ (not . or ..) is accepted, and
# every value that is used later must have the right type.
ENV_NAME_RE='^[A-Za-z0-9._-]+$'
# shellcheck disable=SC2016
if ! printf '%s' "$CFG" | jq -e --arg re "$ENV_NAME_RE" '
  (.environments|keys|all(.[]; test($re) and . != "." and . != "..")) and
  (.environments|all(.[]; type=="object" and
    ((.branches // ["main"])|type=="array" and length>0 and all(.[]; type=="string" and length>0)) and
    ((.wait_timer // 0)|type=="number") and ((.owner_reviewer // false)|type=="boolean"))) and
  (.allowed_action_patterns|all(.[]; type=="string")) and (.topics|all(.[]; type=="string"))' > /dev/null 2>&1; then
  echo "settings file $SETTINGS_FILE: environment names must match $ENV_NAME_RE; branches must be a non-empty array of strings, wait_timer a number, owner_reviewer a boolean; patterns and topics strings" >&2; exit 2
fi
# review_profile: solo (default) or owner-review; sets the pull_request rule of main-protection
REVIEW_PROFILE=$(printf '%s' "$CFG" | jq -r '.review_profile // "solo"')
case "$REVIEW_PROFILE" in solo | owner-review) ;; *) echo "settings file $SETTINGS_FILE: review_profile must be solo or owner-review, got '$(printf '%s' "$REVIEW_PROFILE" | tr -c 'A-Za-z0-9._-' '?' | cut -c1-40)'" >&2; exit 2 ;; esac
# squash_merge_commit_message: COMMIT_MESSAGES (default) | BLANK | PR_BODY. PR_BODY is refused: the PR description is
# not covered by the commit-email scan of the commits, so it would reach main unscanned (REVIEW-final F1).
SQUASH_MSG=$(printf '%s' "$CFG" | jq -r '.squash_merge_commit_message // "COMMIT_MESSAGES"')
case "$SQUASH_MSG" in COMMIT_MESSAGES | BLANK) ;; *) echo "settings file $SETTINGS_FILE: squash_merge_commit_message must be COMMIT_MESSAGES or BLANK, got '$(printf '%s' "$SQUASH_MSG" | tr -c 'A-Za-z0-9._-' '?' | cut -c1-40)'" >&2; exit 2 ;; esac
if [ "$HAVE_OVERRIDE" -eq 1 ]; then
  OVERRIDE_LIST=$(jq -nc --arg c "$OVERRIDE_CHECKS" '$c|split(",")|map(gsub("^\\s+|\\s+$";""))|map(select(length>0))')
  if [ "$OVERRIDE_LIST" = '[]' ]; then echo "--required-checks: empty list" >&2; exit 2; fi
  # additive: config list first, then the extra names; an override can never drop a configured check
  RC_LIST=$(printf '%s' "$CFG" | jq -c --argjson o "$OVERRIDE_LIST" '.required_checks + $o | reduce .[] as $x ([]; if index($x) then . else . + [$x] end)')
else
  RC_LIST=$(printf '%s' "$CFG" | jq -c '.required_checks')
fi
REQUIRE_SIGS=$(printf '%s' "$CFG" | jq -r '.require_signatures')
[ "$OVERRIDE_SIGS" -eq 1 ] && REQUIRE_SIGS=true
STRICT=$(printf '%s' "$CFG" | jq -r '.strict')
DESCRIPTION=$(printf '%s' "$CFG" | jq -r '.description')
TOPICS=$(printf '%s' "$CFG" | jq -c '.topics')
PATTERNS=$(printf '%s' "$CFG" | jq -c '.allowed_action_patterns')
RETENTION=$(printf '%s' "$CFG" | jq -c '.retention_days')

TMP=$(mktemp -d)
trap 'rm -rf "$TMP"' EXIT
ROWS="$TMP/rows"
: > "$ROWS"
FAILS=0

# jq: "desired is a subset of actual" (objects by key, arrays by length + membership).
# shellcheck disable=SC2016
JQ_SUB='def sub($a;$b): if ($a|type)=="object" then (($b|type)=="object") and ([$a|to_entries[]|sub(.value; $b[.key])]|all) elif ($a|type)=="array" then (($b|type)=="array") and (($a|length)==($b|length)) and ([$a[]|. as $x|any($b[]; sub($x; .))]|all) else $a==$b end;'

# ---------------------------------------------------------------- gh wrappers
RC=0; OUT=""; ERR=""

# Classify only on the HTTP status gh reports and the JSON "message" field, never on body substrings.
http_status() { printf '%s' "$ERR" | sed -n 's/.*(HTTP \([0-9][0-9][0-9]\)).*/\1/p' | tail -1; }
api_message() { printf '%s' "$OUT" | jq -r '.message? // empty' 2>/dev/null || true; }
# 5xx and network errors (no HTTP status at all) are retried; 4xx never.
retryable() {
  local s; s=$(http_status)
  case "$s" in 5??) return 0 ;; "") return 0 ;; *) return 1 ;; esac
}
backoff() { sleep $((RETRY_BASE * (1 << ($1 - 1)))); }

# gget PATH [gh args]: GET with up to 3 retries; sets RC OUT ERR
gget() {
  local path=$1 n=0; shift
  while :; do
    RC=0
    OUT=$(gh api "$path" "$@" 2>"$TMP/err" < /dev/null) || RC=$?
    ERR=$(cat "$TMP/err")
    if [ "$RC" -ne 0 ] && retryable && [ "$n" -lt 3 ]; then n=$((n + 1)); backoff "$n"; else break; fi
  done
}

# gwrite METHOD PATH [JSON]: write (same retry rule), or print the plan in dry-run
gwrite() {
  local method=$1 path=$2 json=${3-} n=0
  RC=0; OUT=""; ERR=""
  if [ "$APPLY" -ne 1 ]; then
    if [ -n "$json" ]; then
      echo "  [dry-run] would $method $path  body: $(printf '%s' "$json" | jq -c . | cut -c1-300)"
    else
      echo "  [dry-run] would $method $path"
    fi
    return 0
  fi
  echo "  $method $path"
  [ -z "$json" ] || printf '%s' "$json" > "$TMP/body.json"
  while :; do
    RC=0
    if [ -n "$json" ]; then
      OUT=$(gh api -X "$method" "$path" --input "$TMP/body.json" 2>"$TMP/err" < /dev/null) || RC=$?
    else
      OUT=$(gh api -X "$method" "$path" 2>"$TMP/err" < /dev/null) || RC=$?
    fi
    ERR=$(cat "$TMP/err")
    if [ "$RC" -ne 0 ] && retryable && [ "$n" -lt 3 ]; then
      n=$((n + 1)); echo "  retry $n after transient error ($(http_status))"; backoff "$n"
    else break; fi
  done
}

# Plan limit: HTTP 403/422 AND an exact plan message. Nothing else is a plan limit.
is_plan_err() {
  local s m; s=$(http_status); m=$(api_message)
  case "$s" in 403 | 422) ;; *) return 1 ;; esac
  case "$m" in
    *"Upgrade to GitHub Pro"* | *"GitHub Advanced Security"* | *"GitHub Secret Protection"* | *"GitHub Code Security"* | \
      *"Advanced Security must be enabled"* | *"Secret scanning is not available for this repository"* | \
      *"has not been purchased"*) return 0 ;;
    *) return 1 ;;
  esac
}
err_summary() {
  local m
  m=$(api_message)
  [ -n "$m" ] || m=$(printf '%s' "$ERR" | head -1)
  printf '%s' "$m" | tr '\t\n|' '   ' | cut -c1-110
}

unav_set() { printf '%s' "$2" > "$TMP/unav.$1"; echo "  -> plan-limited ($2)"; }

# handle_err KEY: classify the last failed call (plan limit, or a plain failure the read-back will FAIL)
handle_err() {
  if is_plan_err; then unav_set "$1" "$(err_summary)"; else echo "  FAILED: HTTP $(http_status): $(err_summary)"; fi
}

# Environments: a 422 whose message names the billing plan (deployment_branch_policy / wait_timer rejected). The
# environment stays a critical control for the deploy credential: it is reported FAIL (plan: ...), never UNAVAILABLE.
is_env_plan_err() {
  local m; [ "$(http_status)" = 422 ] || return 1
  m=$(api_message | tr '[:upper:]' '[:lower:]')
  case "$m" in *"billing"* | *"plan"*) return 0 ;; *) return 1 ;; esac
}
ENV_PLAN_REASON="environment branch policies unavailable"
handle_env_err() { # KEY
  if is_plan_err; then unav_set "$1" "$(err_summary)"
  elif is_env_plan_err; then unav_set "$1" "$ENV_PLAN_REASON"
  else echo "  FAILED: HTTP $(http_status): $(err_summary)"; fi
}

compact() { jq -c . 2>/dev/null | cut -c1-300 || true; }
# percent-encode one path segment (environment names are validated, but never trust a name from the API)
urlenc() { printf '%s' "$1" | jq -sRr @uri; }
# printable one-line form of a value that came from the API (no tabs, newlines or pipes in the report)
oneline() { printf '%s' "$1" | tr '\t\n|' '   ' | cut -c1-"${2:-200}"; }

# ensure KEY METHOD PATH DESIRED [CMP]: GET, compare (subset, against CMP when given), write if different. Returns 1 if the write failed.
ensure() {
  local key=$1 method=$2 path=$3 desired=$4 cmp=${5:-$4}
  gget "$path"
  if [ "$RC" -eq 0 ]; then
    echo "  current: $(printf '%s' "$OUT" | compact)"
    if printf '%s' "$OUT" | jq -e --argjson d "$cmp" "$JQ_SUB"' sub($d; .)' > /dev/null 2>&1; then
      echo "  already compliant: $path"; return 0
    fi
  elif is_plan_err; then unav_set "$key" "$(err_summary)"; return 1
  else echo "  current: unreadable ($(err_summary))"; fi
  gwrite "$method" "$path" "$desired"
  if [ "$RC" -ne 0 ]; then handle_err "$key"; return 1; fi
  return 0
}

# ------------------------------------------------------------------ read-back
# Keys that may be UNAVAILABLE on a plan limit. Everything else is critical: not in place = FAIL.
is_noncrit() {
  case "$1" in sa_* | pvr | env_*_reviewer) return 0 ;; *) return 1 ;; esac
}
# add_row SETTING INTENDED ACTUAL RESULT UI [API_FIELD]: API_FIELD names the exact response field
# that was compared (and, where the API shape is unverified, the raw value), so a red row can be
# diagnosed from the report alone.
add_row() {
  local st=${4//@UI@/"$5"}
  printf '%s\t%s\t%s\t%s\t%s\t%s\n' "$1" "$2" "$3" "$st" "$5" "${6-}" >> "$ROWS"
  case "$st" in FAIL* | DRIFT*) FAILS=$((FAILS + 1)) ;; esac
}
status_for() { # K1 K2 EQUAL
  local k1=$1 k2=$2 eq=$3 u=""
  if [ "$eq" = 1 ]; then echo PASS; return; fi
  [ -f "$TMP/unav.$k1" ] && u=$(cat "$TMP/unav.$k1")
  if [ -z "$u" ] && [ -n "$k2" ] && [ -f "$TMP/unav.$k2" ]; then u=$(cat "$TMP/unav.$k2"); fi
  if [ -z "$u" ]; then echo FAIL
  elif is_noncrit "$k1"; then echo "UNAVAILABLE($u)"
  else echo "FAIL (plan: $u; UI: @UI@)"; fi
}
json_sub() { jq -ne --argjson a "$1" --argjson b "$2" "$JQ_SUB"' sub($a;$b)' > /dev/null 2>&1 && echo 1 || echo 0; }

norm_repo() { jq -c '.homepage //= "" | .description //= ""' 2>/dev/null; }

# chk_fields GROUP LABEL PATH DESIRED UI [NORM]: one row per top-level key of DESIRED
chk_fields() {
  local group=$1 label=$2 path=$3 desired=$4 ui=$5 norm=${6:-0} cur ok k want got eq
  gget "$path"; ok=$RC; cur=$OUT
  if [ "$ok" -eq 0 ] && [ "$norm" = 1 ]; then cur=$(printf '%s' "$cur" | norm_repo) || ok=1; fi
  while IFS= read -r k; do
    want=$(printf '%s' "$desired" | jq -c --arg k "$k" '.[$k]')
    if [ "$ok" -eq 0 ]; then
      got=$(printf '%s' "$cur" | jq -c --arg k "$k" '.[$k]') || got='"unreadable"'
    else got='"unreadable"'; fi
    eq=$(json_sub "$want" "$got")
    if [ "$eq" = 0 ] && [ "$group" = actions_fork ] && [ "$k" = require_approval_for_fork_pr_workflows ] && [ "$ok" -eq 0 ] &&
      [ "$got" != true ] && [ "$(printf '%s' "$cur" | jq -r '.run_workflows_from_fork_pull_requests' 2> /dev/null)" = false ]; then
      add_row "$label.$k" "$want" "$got (moot: run_workflows_from_fork_pull_requests=false, so no fork PR workflow runs and no approval applies)" "PASS(moot)" "$ui" "GET $path -> .$k"
      continue
    fi
    add_row "$label.$k" "$want" "$got" "$(status_for "${group}_$k" "$group" "$eq")" "$ui" "GET $path -> .$k"
  done < <(printf '%s' "$desired" | jq -r 'keys_unsorted[]')
}

# chk_val GROUP SETTING WANT GOT UI [GROUP2]
chk_val() { add_row "$2" "$3" "$4" "$(status_for "$1" "${6-}" "$([ "$3" = "$4" ] && echo 1 || echo 0)")" "$5" "${7-}"; }

# ------------------------------------------------------------------ preflight
echo "== Preflight =="
command -v gh > /dev/null || { echo "gh not found" >&2; exit 2; }
if ! gh auth status > /dev/null 2>&1; then echo "gh is not logged in: run 'gh auth login'" >&2; exit 2; fi
gget "repos/$REPO" --jq '.permissions.admin'
if [ "$RC" -ne 0 ]; then echo "cannot read $REPO: $(err_summary)" >&2; exit 2; fi
if [ "$OUT" != "true" ]; then echo "viewer lacks admin on $REPO (permissions.admin=$OUT)" >&2; exit 2; fi
gget "repos/$REPO" --jq '.visibility'
VISIBILITY=${OUT:-unknown}
[ "$RC" -eq 0 ] || VISIBILITY=unknown
gget "repos/$REPO" --jq '.default_branch // "main"'
DEFAULT_BRANCH=main
[ "$RC" -ne 0 ] || [ -z "$OUT" ] || DEFAULT_BRANCH=$OUT
echo "repo: $REPO  visibility: $VISIBILITY  admin: yes  mode: $([ "$APPLY" -eq 1 ] && echo APPLY || echo DRY-RUN)  config: $(basename "$SETTINGS_FILE")  review_profile: $REVIEW_PROFILE"
IS_PRIVATE=0
if [ "$VISIBILITY" = private ] || [ "$VISIBILITY" = internal ]; then IS_PRIVATE=1; fi

# ------------------------------------------------------------------ report
cnt() { awk -F'\t' -v p="$1" '$4 ~ p' "$ROWS" | wc -l | tr -d ' '; }
render() {
  echo "# Repo settings read-back: $REPO"
  echo
  echo "- date: $(date +%F)  mode: $([ "$APPLY" -eq 1 ] && echo apply || echo dry-run)  visibility: $VISIBILITY"
  echo
  echo "| setting | intended | actual | result | UI path | API field compared |"
  echo "|---|---|---|---|---|---|"
  awk -F'\t' '{ for (i=1;i<=NF;i++) gsub(/\|/, "\\|", $i); printf "| %s | %s | %s | %s | %s | %s |\n", $1,$2,$3,$4,$5,$6 }' "$ROWS"
  echo
  echo "Totals: PASS=$(cnt '^PASS') FAIL=$(cnt '^FAIL') DRIFT=$(cnt '^DRIFT') PENDING=$(cnt '^PENDING') UNAVAILABLE=$(cnt '^UNAVAILABLE') MANUAL=$(cnt '^MANUAL')"
  # a critical control the plan does not allow stays FAIL (it sets the exit code); name them so the owner sees why
  local pl pn
  pl=$(awk -F'\t' '$4 ~ /^FAIL \(plan:/ {print $1}' "$ROWS" | paste -sd ';' - | sed 's/;/; /g')
  pn=$(awk -F'\t' '$4 ~ /^FAIL \(plan:/' "$ROWS" | wc -l | tr -d ' ')
  if [ "$pn" -gt 0 ]; then
    echo
    echo "plan-limited critical controls ($pn, each is a FAIL and makes the exit code 1; the plan blocks them, not the kit): $pl"
  fi
}
# ---- commit-email privacy PREFLIGHT, before any write (CRITICAL: a FAIL here stops --apply with exit 1). email-privacy.sh prints rows, never an address.
echo "== Commit email privacy =="
if [ -f "$KIT_DIR/email-privacy.sh" ]; then
  EP_ARGS=(--tsv)
  if [ -n "$REPO_DIR_ARG" ]; then EP_ARGS+=(--repo-dir "$REPO_DIR_ARG"); else EP_ARGS+=(--no-repo); fi
  [ "$APPLY" -eq 1 ] && EP_ARGS+=(--apply)
  bash "$KIT_DIR/email-privacy.sh" "${EP_ARGS[@]}" > "$TMP/email-rows" 2> "$TMP/email-err" < /dev/null || true
  [ ! -s "$TMP/email-err" ] || sed 's/^/  /' "$TMP/email-err"
  if [ -s "$TMP/email-rows" ]; then
    while IFS=$'\t' read -r e1 e2 e3 e4 e5 e6; do add_row "$e1" "$e2" "$e3" "$e4" "$e5" "$e6"; done < "$TMP/email-rows"
  else
    add_row "commit email privacy" "checks run" "email-privacy.sh produced no rows" FAIL "see kit/README.md: Commit email privacy" "email-privacy.sh --tsv"
  fi
else
  add_row "commit email privacy" "checks run" "email-privacy.sh missing" FAIL "see kit/README.md: Commit email privacy" "$KIT_DIR/email-privacy.sh"
fi
# a FAIL here stops --apply before any repo write; a dry-run carries on and only reports it
EMAIL_FAILS=$(awk -F'\t' '$4 ~ /^FAIL/' "$ROWS" | wc -l | tr -d ' ')
if [ "$APPLY" -eq 1 ] && [ "$EMAIL_FAILS" -gt 0 ]; then
  echo
  render
  echo "RESULT: FAIL ($EMAIL_FAILS): commit email privacy failed; nothing was written to the repo (fix the identity, then rerun)" >&2
  exit 1
fi


# GitHub Actions app id for integration_id: read from a recent check-run, never trusted blindly.
resolve_app_id() {
  local id="" sha jqf='[.check_runs[]?|select(.app.slug=="github-actions")|.app.id][0] // empty'
  gget "repos/$REPO/commits/$DEFAULT_BRANCH/check-runs" --jq "$jqf"
  if [ "$RC" -eq 0 ]; then id=$OUT; fi
  if [ -z "$id" ]; then
    gget "repos/$REPO/pulls?state=all&per_page=1" --jq '.[0].head.sha // empty'
    sha=""; [ "$RC" -ne 0 ] || sha=$OUT
    if [ -n "$sha" ]; then
      gget "repos/$REPO/commits/$sha/check-runs" --jq "$jqf"
      if [ "$RC" -eq 0 ]; then id=$OUT; fi
    fi
  fi
  if [ -z "$id" ]; then
    id=$FALLBACK_ACTIONS_APP_ID
    echo "  integration_id: no github-actions check-run found, using proved fallback $id" >&2
  else echo "  integration_id: $id (from a recent check-run)" >&2; fi
  if ! printf '%s' "$id" | grep -Eq '^[0-9]+$'; then
    echo "integration_id is not numeric ('$id'); refusing to build required_status_checks" >&2; exit 2
  fi
  printf '%s' "$id"
}
APP_ID=""
if [ "$RC_LIST" != '[]' ]; then APP_ID=$(resolve_app_id); fi

# ------------------------------------------------------------------ rulesets: rendering, preview, no-weaken guard
# Rendered from the config plus the JSON template. Read-back compares against this, never against live.
build_main_desired() {
  local d; d=$(jq -c . "$KIT_DIR/ruleset-main.json")
  # review_profile decides the review parameters of the pull_request rule; the template keeps the rest
  d=$(printf '%s' "$d" | jq -c --arg p "$REVIEW_PROFILE" '
    (.rules[] | select(.type=="pull_request") | .parameters) += (
      if $p == "owner-review"
      then {required_approving_review_count:1, require_code_owner_review:true, dismiss_stale_reviews_on_push:true, require_last_push_approval:false}
      else {required_approving_review_count:0, require_code_owner_review:false} end)
    | if $p == "owner-review" then .bypass_actors = [] else . end')
  if [ "$REQUIRE_SIGS" = true ]; then
    d=$(printf '%s' "$d" | jq -c '.rules += [{type:"required_signatures"}]')
  fi
  if [ "$RC_LIST" != '[]' ]; then
    d=$(printf '%s' "$d" | jq -c --argjson id "$APP_ID" --argjson c "$RC_LIST" --argjson s "$STRICT" '
      .rules += [{type:"required_status_checks", parameters:{
        strict_required_status_checks_policy:$s, do_not_enforce_on_create:false,
        required_status_checks:($c|map({context:., integration_id:$id}))}}]')
  fi
  printf '%s' "$d"
}

# Documented default-valued rule parameters that the API omits on read-back (the tag `update` rule reads back as
# {"type":"update"}). A live rule is read with those defaults filled in, so an omitted parameter means its default,
# in the read-back, the diff and the no-weaken guard alike.
RULE_DEFAULTS='{"update":{"update_allows_fetch_and_merge":false},
  "required_status_checks":{"do_not_enforce_on_create":false},
  "pull_request":{"dismiss_stale_reviews_on_push":false,"require_code_owner_review":false,"require_last_push_approval":false,"required_review_thread_resolution":false,"required_approving_review_count":0}}'
# shellcheck disable=SC2016
with_defaults() { # LIVE_JSON
  printf '%s' "$1" | jq -c --argjson d "$RULE_DEFAULTS" 'if (.rules | type) == "array" then .rules |= map(. as $r
    | (($d[$r.type] // {}) + ($r.parameters // {})) as $p | if $p == {} then . else .parameters = $p end) else . end' 2> /dev/null || printf '%s' "$1"
}

# list_rulesets: paginated, repository-owned only; sets RC and OUT (a JSON array)
list_rulesets() {
  gget "repos/$REPO/rulesets?includes_parents=false&per_page=100" --paginate \
    --jq '.[]|select((.source_type // "Repository")=="Repository")'
  if [ "$RC" -eq 0 ]; then OUT=$(printf '%s\n' "$OUT" | jq -sc '.' 2>/dev/null) || OUT='[]'; fi
}

# live rules whose type the desired ruleset does not declare: JSON array of {type,parameters?}
undeclared_rules() { # ACTUAL DESIRED
  printf '%s' "$1" | jq -c --argjson d "$2" '[.rules[]?
    | select(.type as $t | ($d.rules|map(.type)|index($t))|not)
    | {type} + (if .parameters then {parameters} else {} end)]' 2>/dev/null || echo '[]'
}


# final_desired ACTUAL DESIRED: the body that would be PUT (live rules the config does not declare are kept unless --prune)
final_desired() {
  local ex
  ex=$(undeclared_rules "$1" "$2")
  if [ "$ex" != '[]' ] && [ "$PRUNE" -ne 1 ]; then printf '%s' "$2" | jq -c --argjson k "$ex" '.rules += $k'; else printf '%s' "$2"; fi
}

# weaken_fields LIVE FINAL_DESIRED: JSON array naming every compared field on which the rendered ruleset is
# LESS strict than the live one: pull_request approval count, code-owner review, dismiss-stale, thread
# resolution, last-push approval; required checks (a live check missing from the rendered list), strict;
# enforcement; bypass list (an actor, or its bypass_mode, not in live); removal of any rule type; target; the ref
# conditions (a live include pattern the rendered include lacks, a rendered exclude pattern live lacks); a live
# check pinned to an integration_id the rendered body does not carry; a set live rule parameter the template drops
# (an object parameter is set only if any of its values is set).
# shellcheck disable=SC2016
weaken_fields() {
  jq -nc --argjson l "$1" --argjson d "$2" '
    def rule($r; $t): [$r.rules[]? | select(.type == $t)][0];
    def pr($r): (rule($r; "pull_request").parameters // {});
    def rsc($r): (rule($r; "required_status_checks").parameters // {});
    def types($r): [$r.rules[]?.type];
    def checks($r): [rsc($r).required_status_checks[]?.context];
    def actors($r): [$r.bypass_actors[]? | {actor_id, actor_type, bypass_mode}];
    def rank($e): ({"disabled":0, "evaluate":1, "active":2})[($e // "")] // 0;
    def inc($r): ($r.conditions.ref_name.include // []);
    def exc($r): ($r.conditions.ref_name.exclude // []);
    def pairs($r): [rsc($r).required_status_checks[]? | {context, integration_id}];
    # An object counts as set only if one of its values is set: GitHub reads back default-valued nested
    # parameters such as dismissal_restriction {"enabled":false,"allowed_actors":[]}, which restrict nothing.
    def isset($v): if ($v | type) == "object" then any($v[]; isset(.))
      else ($v != null and $v != false and $v != [] and $v != 0 and $v != "") end;
    [
      (types($l)[] | select(. as $t | (types($d) | index($t)) | not) | "rule removed: " + .),
      (if rule($l; "pull_request") != null and rule($d; "pull_request") != null then
         (if (pr($d).required_approving_review_count // 0) < (pr($l).required_approving_review_count // 0)
          then "pull_request.required_approving_review_count" else empty end),
         (("require_code_owner_review", "dismiss_stale_reviews_on_push", "required_review_thread_resolution", "require_last_push_approval") as $k
          | select((pr($l)[$k] // false) and ((pr($d)[$k] // false) | not)) | "pull_request." + $k)
       else empty end),
      (if rule($l; "required_status_checks") != null and rule($d; "required_status_checks") != null then
         (if (checks($l) - checks($d)) != [] then "required_status_checks.required_status_checks (fewer checks)" else empty end),
         (if (rsc($l).strict_required_status_checks_policy // false) and ((rsc($d).strict_required_status_checks_policy // false) | not)
          then "required_status_checks.strict_required_status_checks_policy" else empty end)
       else empty end),
      (if rule($l; "update") != null and rule($d; "update") != null
          and (rule($d; "update").parameters.update_allows_fetch_and_merge // false) and ((rule($l; "update").parameters.update_allows_fetch_and_merge // false) | not)
       then "update.update_allows_fetch_and_merge (widened)" else empty end),
      (if rank($d.enforcement) < rank($l.enforcement) then "enforcement" else empty end),
      (if any(actors($d)[]; . as $a | any(actors($l)[]; . == $a) | not) then "bypass_actors" else empty end),
      (if ($l.target // null) != null and $l.target != $d.target then "target" else empty end),
      (if any(inc($l)[]; . as $p | (inc($d) | index($p)) == null) then "conditions.ref_name.include (narrowed)" else empty end),
      (if any(exc($d)[]; . as $p | (exc($l) | index($p)) == null) then "conditions.ref_name.exclude (added)" else empty end),
      (if rule($l; "required_status_checks") != null and rule($d; "required_status_checks") != null
          and any(pairs($l)[]; . as $p | $p.integration_id != null and (checks($d) | index($p.context)) != null and (pairs($d) | index([$p])) == null)
       then "required_status_checks.integration_id" else empty end),
      (types($l)[] as $t | select(types($d) | index($t)) | (rule($l; $t).parameters // {}) as $lp | (rule($d; $t).parameters // {}) as $dp
        | ($lp | keys[]) as $k | select(($dp | has($k)) | not) | select(isset($lp[$k])) | $t + "." + $k + " (parameter dropped)")
    ]'
}

# invariant_violations KEY DESIRED: static, independent of live and of --allow-weaken. The rendered main ruleset must
# target branches and include ~DEFAULT_BRANCH, the tag rulesets must target tags and include refs/tags/v*, and none
# may exclude anything; enforcement must be active, nobody may bypass (one exception below), and the core rule types
# must be present: otherwise a template edit could switch the protection off. The exception: ruleset_tags_create (the
# `creation` rule of the v* tags) may carry exactly one bypass actor, the repository Admin role (RepositoryRole 5,
# always), so the owner can still cut a release; the update/deletion ruleset (ruleset_tags) keeps an empty bypass list.
# shellcheck disable=SC2016
invariant_violations() {
  printf '%s' "$2" | jq -r --arg k "$1" '
    (if $k == "ruleset_main" then {t:"branch", i:"~DEFAULT_BRANCH", r:["pull_request","non_fast_forward","deletion"], b:[]}
     elif $k == "ruleset_tags_create" then {t:"tag", i:"refs/tags/v*", r:["creation"], b:[{actor_id:5, actor_type:"RepositoryRole", bypass_mode:"always"}]}
     else {t:"tag", i:"refs/tags/v*", r:["deletion","non_fast_forward","update"], b:[]} end) as $w
    | [ (if .target != $w.t then "target must be " + $w.t else empty end),
        (if ((.conditions.ref_name.include // []) | index($w.i)) == null then "include must contain " + $w.i else empty end),
        (if (.conditions.ref_name.exclude // []) != [] then "exclude must be empty" else empty end),
        (if .enforcement != "active" then "enforcement must be active" else empty end),
        (if ((.bypass_actors // []) | map({actor_id, actor_type, bypass_mode})) != $w.b
         then (if $w.b == [] then "bypass_actors must be empty" else "bypass_actors must be exactly the repository Admin role (RepositoryRole 5, always)" end) else empty end),
        ($w.r[] as $t | select(([.rules[]?.type] | index($t)) == null) | "rule " + $t + " must be present") ] | join("; ")'
}

# ruleset_diff LIVE FINAL_DESIRED: field-level lines, live -> rendered
# shellcheck disable=SC2016
ruleset_diff() {
  jq -nr --argjson l "$1" --argjson d "$2" '
    def norm: {name, target, enforcement, bypass_actors: (.bypass_actors // []), conditions,
      rules: ((.rules // []) | map({key: .type, value: ((.parameters // {})
        | if (.required_status_checks | type) == "array" then .required_status_checks |= (map(.context) | sort) else . end)}) | from_entries)};
    def flat: reduce (tostream | select(length == 2)) as $e ({}; .[($e[0] | map(tostring) | join("."))] = $e[1]);
    (($l | norm) | flat) as $a | (($d | norm) | flat) as $b
    | ([$a, $b] | map(keys) | add | unique[]) as $k
    | if ($a | has($k)) and ($b | has($k)) then
        (select($a[$k] != $b[$k]) | "  ~ \($k): live \($a[$k] | tojson) -> rendered \($b[$k] | tojson)")
      elif ($b | has($k)) then "  + \($k): \($b[$k] | tojson) (only in rendered)"
      else "  - \($k): live \($a[$k] | tojson) (not in rendered; the PUT removes it)" end'
}

# read_failed KEY NAME WHAT: a live ruleset state could not be read during the preview. Fail closed: a FAIL row, a
# marker that stops every write (--apply exits 1 before any PUT) and makes the dry-run exit 1. A plan limit is
# reported by the read-back as FAIL (plan: ...) instead.
read_failed() {
  if is_plan_err; then unav_set "$1" "$(err_summary)"; fi
  printf '%s' "$(err_summary)" > "$TMP/getfail.$1"
  if ! is_plan_err; then
    add_row "ruleset $2 live read" "readable" "unreadable: $(oneline "$(err_summary)" 100) ($3)" "FAIL" "Settings > Rules > Rulesets (nothing is written until the live state can be read)" "GET repos/$REPO/rulesets"
    : > "$TMP/read_block"; : > "$TMP/readrow.$1"
  fi
}

# preview_ruleset KEY DESIRED: print the full body that would be sent, the field-level diff against live and the
# no-weaken verdict. Runs before any write, so the owner reads it before --apply.
preview_ruleset() {
  local key=$1 desired=$2 name id actual="" fd w inv
  name=$(printf '%s' "$desired" | jq -r .name)
  inv=$(invariant_violations "$key" "$desired")
  if [ -n "$inv" ]; then
    echo "-- $name: protected-ref invariant violated: $inv -- REFUSED, nothing is written (--allow-weaken does not override) --"
    add_row "ruleset $name protected refs" "branch/tag target and ref conditions that protect the default branch / release tags" "$inv" "FAIL" "the rendered template (ruleset-*.json) was edited; --allow-weaken does not override" "static check of the rendered body"
    : > "$TMP/invariant_block"
  fi
  list_rulesets; id=""
  if [ "$RC" -eq 0 ]; then
    id=$(printf '%s' "$OUT" | jq -r --arg n "$name" '[.[]|select(.name==$n)][0].id // empty')
    if [ -n "$id" ]; then
      gget "repos/$REPO/rulesets/$id"
      if [ "$RC" -eq 0 ]; then actual=$(with_defaults "$OUT")
      else read_failed "$key" "$name" "ruleset $id"; fi
    fi
  else
    read_failed "$key" "$name" "the ruleset list"
    echo "-- $name: live state unknown; nothing will be written --"
    return 0
  fi
  fd=$desired
  [ -z "$actual" ] || fd=$(final_desired "$actual" "$desired")
  echo "-- $name: full rendered body (review_profile=$REVIEW_PROFILE) --"
  printf '%s\n' "$fd" | jq .
  if [ -z "$id" ]; then echo "-- $name: no live ruleset; it would be created with the body above --"; return 0; fi
  if [ -z "$actual" ]; then echo "-- $name: live ruleset unreadable; no diff, and nothing will be written to it --"; return 0; fi
  echo "-- $name: field-level diff, live -> rendered (no lines = identical) --"
  ruleset_diff "$actual" "$fd"
  w=$(weaken_fields "$actual" "$fd")
  if [ "$w" != '[]' ]; then
    w=$(printf '%s' "$w" | jq -r 'join(", ")')
    if [ "$ALLOW_WEAKEN" -eq 1 ]; then
      echo "-- $name: would weaken: $w (allowed by --allow-weaken) --"
      add_row "ruleset $name no-weaken guard" "not less strict than live" "would weaken: $w (allowed by --allow-weaken)" "WARN" "Settings > Rules > Rulesets" "GET repos/$REPO/rulesets/$id"
    else
      echo "-- $name: would weaken: $w -- REFUSED, no PUT (--allow-weaken overrides) --"
      add_row "ruleset $name no-weaken guard" "not less strict than live" "would weaken: $w" "FAIL" "Settings > Rules > Rulesets > $name (read the diff above; --allow-weaken overrides)" "GET repos/$REPO/rulesets/$id"
      : > "$TMP/weaken_block"
    fi
  fi
}

MAIN_DESIRED=$(build_main_desired)
TAGS_DESIRED=$(jq -c . "$KIT_DIR/ruleset-tags.json")
TAGS_CREATE_DESIRED=$(jq -c . "$KIT_DIR/ruleset-tags-create.json")
echo "== Ruleset preview and no-weaken guard (before any write) =="
preview_ruleset ruleset_main "$MAIN_DESIRED"
preview_ruleset ruleset_tags "$TAGS_DESIRED"
preview_ruleset ruleset_tags_create "$TAGS_CREATE_DESIRED"
if [ "$APPLY" -eq 1 ] && { [ -f "$TMP/weaken_block" ] || [ -f "$TMP/invariant_block" ] || [ -f "$TMP/read_block" ]; }; then
  echo
  render
  if [ -f "$TMP/invariant_block" ]; then
    echo "RESULT: FAIL: a ruleset template does not protect the default branch / release tags (--allow-weaken does not override); nothing was written to the repo" >&2
  elif [ -f "$TMP/read_block" ]; then
    echo "RESULT: FAIL: the live ruleset state could not be read, so the no-weaken guard cannot run; nothing was written to the repo (rerun once the API answers)" >&2
  else
    echo "RESULT: FAIL: a ruleset PUT would weaken the live ruleset; nothing was written to the repo (read the diff above; rerun with --allow-weaken only if the weaker ruleset is intended)" >&2
  fi
  exit 1
fi


# -------------------------------------------------------------- a. repo PATCH
echo "== a. Repository settings =="
REPO_DESIRED=$(jq -nc --arg d "$DESCRIPTION" --arg m "$SQUASH_MSG" '{
  allow_squash_merge:true, allow_merge_commit:false, allow_rebase_merge:false,
  squash_merge_commit_title:"PR_TITLE", squash_merge_commit_message:$m,
  allow_update_branch:true, delete_branch_on_merge:true, allow_auto_merge:true,
  has_wiki:false, has_projects:false, has_discussions:false, has_issues:true,
  web_commit_signoff_required:false, description:$d, homepage:""}')
gget "repos/$REPO"
CUR=$(printf '%s' "$OUT" | norm_repo) || CUR='{}'
# Moving a live PR_BODY to COMMIT_MESSAGES is a declared change (a plain DRIFT field), not a weakening: the no-weaken
# guard compares rulesets only, and this field is not one.
# squash title and message must be sent together (API requires the title with the message)
DIFF=$(jq -nc --argjson d "$REPO_DESIRED" --argjson c "$CUR" '
  ($d | with_entries(select(.value != $c[.key]))) as $x
  | if ($x|has("squash_merge_commit_message")) or ($x|has("squash_merge_commit_title"))
    then $x + {squash_merge_commit_title:$d.squash_merge_commit_title, squash_merge_commit_message:$d.squash_merge_commit_message}
    else $x end')
echo "  differing fields: $DIFF"
if [ "$DIFF" = '{}' ]; then
  echo "  already compliant"
else
  gwrite PATCH "repos/$REPO" "$DIFF"
  if [ "$RC" -ne 0 ]; then
    echo "  bulk PATCH failed ($(err_summary)); retrying field by field"
    # one PATCH per field, except squash title and message, which the API wants together
    while IFS= read -r body; do
      [ -n "$body" ] || continue
      gwrite PATCH "repos/$REPO" "$body"
      if [ "$RC" -ne 0 ]; then handle_err "repo_$(printf '%s' "$body" | jq -r 'keys[0]')"; fi
    done < <(printf '%s' "$DIFF" | jq -c '
      (del(.squash_merge_commit_title, .squash_merge_commit_message) | to_entries[] | {(.key): .value}),
      (select(has("squash_merge_commit_message") or has("squash_merge_commit_title"))
        | {squash_merge_commit_title, squash_merge_commit_message})')
  fi
fi

# ------------------------------------------------------------------ b. topics
echo "== b. Topics =="
gget "repos/$REPO/topics"
CUR_TOPICS=$(printf '%s' "$OUT" | jq -c '.names|sort' 2>/dev/null || echo null)
WANT_TOPICS=$(printf '%s' "$TOPICS" | jq -c 'sort')
echo "  current: $CUR_TOPICS"
if [ "$CUR_TOPICS" = "$WANT_TOPICS" ]; then echo "  already compliant"; else
  gwrite PUT "repos/$REPO/topics" "$(jq -nc --argjson n "$TOPICS" '{names:$n}')"
  if [ "$RC" -ne 0 ]; then handle_err topics; fi
fi

# ---------------------------------------------------------------- c. Dependabot
echo "== c. Dependabot and secret scanning =="
probe_enabled() { # PATH -> enabled|disabled|unreadable ; HTTP 404 = disabled
  gget "$1"
  printf '%s' "${OUT:-<empty body>}$([ "$RC" -eq 0 ] || printf ' (HTTP %s)' "$(http_status)")" > "$TMP/probe.raw"
  if [ "$RC" -eq 0 ] && [ -z "$OUT" ]; then echo enabled   # 204 No Content
  elif [ "$RC" -eq 0 ]; then
    # {"enabled":true,"paused":true} is NOT enabled (automated security fixes that are paused do nothing)
    local e; e=$(printf '%s' "$OUT" | jq -r 'if type=="object" and has("enabled") then ((.enabled==true and (.paused // false)==false)|tostring) else "true" end' 2>/dev/null || echo true)
    [ "$e" = true ] && echo enabled || echo disabled
  elif [ "$(http_status)" = 404 ]; then echo disabled
  else echo unreadable; fi
}
for ep in vulnerability-alerts automated-security-fixes; do
  st=$(probe_enabled "repos/$REPO/$ep")
  echo "  $ep: $st"
  if [ "$st" != enabled ]; then
    gwrite PUT "repos/$REPO/$ep"
    if [ "$RC" -ne 0 ]; then handle_err "dep_$ep"; fi
  fi
done
# security_and_analysis features: non-critical; an exact plan message => UNAVAILABLE(plan)
gget "repos/$REPO"
for feat in secret_scanning secret_scanning_push_protection advanced_security; do
  st=$(printf '%s' "$OUT" | jq -r --arg f "$feat" '.security_and_analysis[$f].status // "absent"' 2>/dev/null || echo absent)
  echo "  $feat: $st"
  if [ "$st" != enabled ]; then
    gwrite PATCH "repos/$REPO" "$(jq -nc --arg f "$feat" '{security_and_analysis:{($f):{status:"enabled"}}}')"
    if [ "$RC" -ne 0 ]; then handle_err "sa_$feat"
    elif [ "$APPLY" -eq 1 ]; then echo "  response .security_and_analysis: $(printf '%s' "$OUT" | jq -c '.security_and_analysis' 2>/dev/null | cut -c1-300)"; fi
  fi
done
echo "  dependency graph: no documented write endpoint; enabled implicitly by Dependabot alerts (probe only)"

# --------------------------------------------------------- d. private vuln reporting
echo "== d. Private vulnerability reporting =="
st=$(probe_enabled "repos/$REPO/private-vulnerability-reporting")
echo "  current: $st"
if [ "$st" != enabled ]; then
  gwrite PUT "repos/$REPO/private-vulnerability-reporting"
  if [ "$RC" -ne 0 ]; then
    case "$(http_status)" in
      403 | 422) if [ "$IS_PRIVATE" -eq 1 ] && printf '%s' "$(api_message)" | grep -qi 'private vulnerability reporting'; then
          unav_set pvr "private repo"; else handle_err pvr; fi ;;
      404) if [ "$IS_PRIVATE" -eq 1 ]; then unav_set pvr "public only"; else handle_err pvr; fi ;;
      *) handle_err pvr ;;
    esac
  elif [ "$APPLY" -eq 1 ] && [ "$IS_PRIVATE" -eq 1 ] &&
    [ "$(probe_enabled "repos/$REPO/private-vulnerability-reporting")" != enabled ]; then
    unav_set pvr "private repo"
  fi
fi

# ------------------------------------------------------------------ e/f. rulesets (applied below)
# apply_ruleset KEY DESIRED
apply_ruleset() {
  local key=$1 desired=$2 name id actual extras w
  name=$(printf '%s' "$desired" | jq -r .name)
  list_rulesets
  if [ "$RC" -ne 0 ]; then
    if is_plan_err; then unav_set "$key" "$(err_summary)"
    else
      echo "  FAILED listing rulesets: $(err_summary); not writing"
      add_row "ruleset $name live read" "readable" "unreadable: $(oneline "$(err_summary)" 100) (the ruleset list)" "FAIL" "Settings > Rules > Rulesets (apply wrote nothing to this ruleset)" "GET repos/$REPO/rulesets"
    fi
    return 0
  fi
  id=$(printf '%s' "$OUT" | jq -r --arg n "$name" '[.[]|select(.name==$n)][0].id // empty')
  if [ -n "$id" ]; then
    if [ -f "$TMP/getfail.$key" ]; then
      echo "  FAILED reading ruleset $id: $(cat "$TMP/getfail.$key"); not writing"
      return 0
    fi
    gget "repos/$REPO/rulesets/$id"
    if [ "$RC" -ne 0 ]; then
      # Never PUT from a state that could not be read: the body would silently drop undeclared rules.
      if is_plan_err; then unav_set "$key" "$(err_summary)"; fi
      echo "  FAILED reading ruleset $id: $(err_summary); not writing"
      printf '%s' "$(err_summary)" > "$TMP/getfail.$key"
      return 0
    fi
    actual=$(with_defaults "$OUT")
    extras=$(undeclared_rules "$actual" "$desired")
    if [ "$extras" != '[]' ]; then
      if [ "$PRUNE" -eq 1 ]; then echo "  --prune: removing undeclared live rules: $(printf '%s' "$extras" | jq -c '[.[].type]')"
      else
        echo "  keeping undeclared live rules $(printf '%s' "$extras" | jq -c '[.[].type]') (reported as DRIFT; --prune removes them)"
        desired=$(printf '%s' "$desired" | jq -c --argjson k "$extras" '.rules += $k')
      fi
    fi
    if printf '%s' "$actual" | jq -e --argjson d "$desired" "$JQ_SUB"' sub($d; .)' > /dev/null 2>&1; then
      echo "  $name (id $id) already compliant"; return 0
    fi
    # the guard runs again here, on the state just read: a ruleset changed since the preview is judged as it is now
    w=$(weaken_fields "$actual" "$desired")
    if [ "$w" != '[]' ]; then
      w=$(printf '%s' "$w" | jq -r 'join(", ")')
      if [ "$ALLOW_WEAKEN" -eq 1 ]; then echo "  would weaken: $w (allowed by --allow-weaken)"
      else
        echo "  $name (id $id) would weaken the live ruleset at write time: $w -- REFUSED, no PUT"
        add_row "ruleset $name no-weaken guard (at write)" "not less strict than live" "would weaken: $w" "FAIL" "Settings > Rules > Rulesets > $name (changed since the preview; --allow-weaken overrides)" "GET repos/$REPO/rulesets/$id"
        return 0
      fi
    fi
    echo "  $name (id $id) differs; updating"
    gwrite PUT "repos/$REPO/rulesets/$id" "$desired"
  else
    echo "  $name does not exist; creating"
    gwrite POST "repos/$REPO/rulesets" "$desired"
  fi
  if [ "$RC" -ne 0 ]; then handle_err "$key"; fi
}

echo "== e. Ruleset main-protection =="
apply_ruleset ruleset_main "$MAIN_DESIRED"
echo "== f. Ruleset release-tags =="
apply_ruleset ruleset_tags "$TAGS_DESIRED"
echo "== f2. Ruleset release-tags-create =="
apply_ruleset ruleset_tags_create "$TAGS_CREATE_DESIRED"

# ------------------------------------------------------------------ g. Actions
echo "== g. Actions =="
# No field-stripping fallback: if sha_pinning_required is rejected, the read-back row is FAIL.
ACT_PERM='{"enabled":true,"allowed_actions":"selected","sha_pinning_required":true}'
ensure actions_perm PUT "repos/$REPO/actions/permissions" "$ACT_PERM" || true
SELECTED_DESIRED=$(jq -nc --argjson p "$PATTERNS" '{github_owned_allowed:true,verified_allowed:false,patterns_allowed:$p}')
ensure actions_selected PUT "repos/$REPO/actions/permissions/selected-actions" "$SELECTED_DESIRED" || true
WORKFLOW_DESIRED='{"default_workflow_permissions":"read","can_approve_pull_request_reviews":false}'
ensure actions_workflow PUT "repos/$REPO/actions/permissions/workflow" "$WORKFLOW_DESIRED" || true
RETENTION_DESIRED=$(jq -nc --argjson d "$RETENTION" '{days:$d}')
ensure actions_retention PUT "repos/$REPO/actions/permissions/artifact-and-log-retention" "$RETENTION_DESIRED" || true
FORK_DESIRED='{"run_workflows_from_fork_pull_requests":false,"send_write_tokens_to_workflows":false,"send_secrets_and_variables":false,"require_approval_for_fork_pr_workflows":true}'
if [ "$IS_PRIVATE" -eq 1 ]; then
  # require_approval_for_fork_pr_workflows is moot while no fork PR workflow runs: a personal repo reads it back false
  # after a 2xx PUT. When run_workflows is already false, compare with that field as the live value.
  gget "repos/$REPO/actions/permissions/fork-pr-workflows-private-repos"
  FORK_CMP=$FORK_DESIRED
  if [ "$RC" -eq 0 ] && [ "$(printf '%s' "$OUT" | jq -r '.run_workflows_from_fork_pull_requests' 2> /dev/null)" = false ]; then
    FORK_CMP=$(printf '%s' "$FORK_DESIRED" | jq -c --argjson c "$OUT" 'if $c | has("require_approval_for_fork_pr_workflows") then .require_approval_for_fork_pr_workflows = $c.require_approval_for_fork_pr_workflows else . end')
  fi
  ensure actions_fork PUT "repos/$REPO/actions/permissions/fork-pr-workflows-private-repos" "$FORK_DESIRED" "$FORK_CMP" || true
else
  echo "  fork-pr-workflows-private-repos: skipped (repo is public)"
fi

# ------------------------------------------------------------- h. environments
echo "== h. Environments =="
# custom_branch_policies with a policy per configured branch; protected_branches does nothing
# when the repo is protected by rulesets only.
ENV_POLICY='{"deployment_branch_policy":{"protected_branches":false,"custom_branch_policies":true}}'
ENV_NAMES=$(printf '%s' "$CFG" | jq -r '.environments|keys_unsorted[]')
env_cfg() { printf '%s' "$CFG" | jq -c --arg e "$1" ".environments[\$e]|$2"; }
env_rules() { # JSON KIND -> count of required_reviewers or the wait_timer value
  if [ "$2" = reviewers ]; then
    printf '%s' "$1" | jq -r '[.protection_rules[]?|select(.type=="required_reviewers")]|length' 2>/dev/null || echo 0
  else
    printf '%s' "$1" | jq -r '[.protection_rules[]?|select(.type=="wait_timer")|.wait_timer][0] // 0' 2>/dev/null || echo 0
  fi
}
# env_policies EP: ALL deployment policies of the environment, every type (branch AND tag), paginated.
# Sets RC; OUT is a JSON array [{id,name,type}] sorted by type, name. A policy without a type reads
# "unknown", so it can never be mistaken for the declared branch policy.
env_policies() {
  gget "$1/deployment-branch-policies?per_page=100" --paginate \
    --jq '.branch_policies[]?|{id,name,type:(.type // "unknown")}'
  if [ "$RC" -eq 0 ]; then OUT=$(printf '%s\n' "$OUT" | jq -sc 'sort_by(.type,.name)' 2>/dev/null) || RC=1; fi
}
# wanted policies of environment $1 as [{name,type}] sorted like env_policies
want_policies() { env_cfg "$1" '(.branches // ["main"])|map({name:.,type:"branch"})|sort_by(.type,.name)'; }
# Plan limit for the production reviewer: the precise plan messages, or a 403/422 whose message names
# the plan/Enterprise requirement. Any other failure (5xx, 404, bad lookup, anything else) is a FAIL.
is_reviewer_plan_err() {
  local s m; is_plan_err && return 0
  s=$(http_status); m=$(api_message | tr '[:upper:]' '[:lower:]')
  case "$s" in 403 | 422) ;; *) return 1 ;; esac
  case "$m" in *"enterprise"* | *"upgrade to github"* | *"required reviewers"*) return 0 ;; *) return 1 ;; esac
}
while IFS= read -r e; do
  [ -n "$e" ] || continue
  echo " -- $e"
  ep="repos/$REPO/environments/$(urlenc "$e")"
  want_wt=$(env_cfg "$e" '.wait_timer // 0')
  want_rev=$(env_cfg "$e" '.owner_reviewer // false')
  want_pol=$(want_policies "$e")
  gget "$ep"
  if [ "$RC" -ne 0 ] && is_plan_err; then unav_set "env_$e" "$(err_summary)"; continue; fi
  extras=$(jq -nc --argjson w "$want_wt" '{wait_timer:$w}'); comp=0
  if [ "$RC" -eq 0 ]; then
    live=$OUT; extras='{}'
    [ "$(env_rules "$live" wait)" = "$want_wt" ] || extras=$(jq -nc --argjson w "$want_wt" '{wait_timer:$w}')
    if [ "$want_rev" = false ] && [ "$(env_rules "$live" reviewers)" != 0 ]; then extras=$(printf '%s' "$extras" | jq -c '. + {reviewers:[]}'); fi
    if [ "$extras" = '{}' ]; then comp=$(json_sub "$ENV_POLICY" "$live"); fi
  fi
  if [ "$comp" = 1 ]; then echo "  already compliant"; else
    gwrite PUT "$ep" "$(printf '%s' "$ENV_POLICY" | jq -c --argjson x "$extras" '. + $x')"
    if [ "$RC" -ne 0 ]; then handle_env_err "env_$e"; fi
  fi
  # deployment policies, every type: create the missing declared ones, prune (with --prune) all others
  env_policies "$ep"
  if [ "$RC" -ne 0 ] && [ "$(http_status)" != 404 ]; then
    echo "  FAILED reading deployment policies: $(err_summary); not changing them"
  else
    have='[]'; [ "$RC" -ne 0 ] || have=$OUT
    while IFS= read -r pol; do
      [ -n "$pol" ] || continue
      if ! printf '%s' "$have" | jq -e --argjson p "$pol" 'any(.[]; .name==$p.name and .type==$p.type)' > /dev/null 2>&1; then
        gwrite POST "$ep/deployment-branch-policies" "$pol"
        if [ "$RC" -ne 0 ]; then
          if [ -f "$TMP/unav.env_$e" ] && [ "$(http_status)" = 404 ]; then
            unav_set "env_${e}_policy" "$ENV_PLAN_REASON"
          else handle_env_err "env_${e}_policy"; fi
        fi
      fi
    done < <(printf '%s' "$want_pol" | jq -c '.[]')
    if [ "$PRUNE" -eq 1 ]; then
      env_policies "$ep"
      if [ "$RC" -eq 0 ]; then
        for pid in $(printf '%s' "$OUT" | jq -r --argjson w "$want_pol" '.[]|select(. as $p|any($w[]; .name==$p.name and .type==$p.type)|not)|.id'); do
          case "$pid" in '' | *[!0-9]*) continue ;; esac
          echo "  --prune: removing undeclared deployment policy $pid"
          gwrite DELETE "$ep/deployment-branch-policies/$pid"
        done
      fi
    fi
  fi
  # owner as required reviewer (non-critical: needs a plan that supports it)
  if [ "$want_rev" = true ] && [ ! -f "$TMP/unav.env_$e" ]; then
    gget "$ep"
    if [ "$RC" -eq 0 ] && [ "$(env_rules "$OUT" reviewers)" != 0 ]; then
      echo "  required reviewer: present"
    else
      gget "users/$OWNER" --jq '.id'
      OWNER_ID=$OUT
      if [ "$RC" -ne 0 ] || ! printf '%s' "$OWNER_ID" | grep -Eq '^[0-9]+$'; then
        echo "  FAILED: cannot look up the owner id for the reviewer ($(err_summary)); not a plan limit"
      else
        gwrite PUT "$ep" "$(printf '%s' "$ENV_POLICY" | jq -c --argjson id "$OWNER_ID" --argjson w "$want_wt" '. + {wait_timer:$w, reviewers:[{type:"User",id:$id}]}')"
        if [ "$RC" -ne 0 ]; then
          if is_reviewer_plan_err; then
            unav_set "env_${e}_reviewer" "plan: $(err_summary)"
            if [ "$APPLY" -eq 1 ]; then
              echo "  reviewer not accepted by the plan; keeping the environment without reviewer"
              gwrite PUT "$ep" "$(printf '%s' "$ENV_POLICY" | jq -c --argjson w "$want_wt" '. + {wait_timer:$w}')"
              if [ "$RC" -ne 0 ]; then handle_env_err "env_$e"; fi
            fi
          else
            echo "  FAILED setting the reviewer: HTTP $(http_status): $(err_summary); not a plan limit"
          fi
        elif [ "$APPLY" -eq 1 ]; then
          gget "$ep"
          if [ "$RC" -ne 0 ]; then
            echo "  FAILED reading the environment back: $(err_summary)"
          elif [ "$(env_rules "$OUT" reviewers)" = 0 ]; then
            unav_set "env_${e}_reviewer" "plan: PUT accepted but 0 reviewers read back; required reviewers on private repos need Enterprise"
          fi
        fi
      fi
    fi
  fi
done <<< "$ENV_NAMES"

# ------------------------------------------------------------------ i. audits
echo "== i. Read-only audits (names only, never values) =="
audit_list() { # LABEL PATH JQ EXPECT_NONE UI
  gget "$2" --paginate --jq "$3"
  if [ "$RC" -ne 0 ]; then
    add_row "$1" "n/a (audit)" "unreadable" "UNAVAILABLE($(err_summary))" "$5" "GET $2 -> $3"; return 0
  fi
  local names; names=$(printf '%s' "$OUT" | tr '\n' ',' | sed 's/,$//')
  echo "  $1: ${names:-none}"
  if [ "$4" = 1 ]; then
    add_row "$1" "none" "${names:-none}" "$([ -z "$names" ] && echo PASS || echo FAIL)" "$5" "GET $2 -> $3"
  else
    add_row "$1 (names only)" "n/a (audit)" "${names:-none}" PASS "$5" "GET $2 -> $3"
  fi
}
audit_list "webhooks" "repos/$REPO/hooks" '.[].id' 1 "Settings > Webhooks"
audit_list "deploy keys" "repos/$REPO/keys" '.[].title' 1 "Settings > Deploy keys"
audit_list "actions secrets" "repos/$REPO/actions/secrets" '.secrets[].name' 0 "Settings > Secrets and variables > Actions"
audit_list "actions variables" "repos/$REPO/actions/variables" '.variables[].name' 0 "Settings > Secrets and variables > Actions"
audit_list "dependabot secrets" "repos/$REPO/dependabot/secrets" '.secrets[].name' 0 "Settings > Secrets and variables > Dependabot"
audit_list "codespaces secrets" "repos/$REPO/codespaces/secrets" '.secrets[].name' 0 "Settings > Secrets and variables > Codespaces"
while IFS= read -r e; do
  [ -n "$e" ] || continue
  audit_list "environment $e secrets" "repos/$REPO/environments/$(urlenc "$e")/secrets" '.secrets[].name' 0 "Settings > Environments > $e"
done <<< "$ENV_NAMES"
# Live environments the config does not declare: DRIFT (never deleted by the script), plus their secret names.
gget "repos/$REPO/environments?per_page=100" --paginate --jq '.environments[]?.name'
if [ "$RC" -ne 0 ]; then
  add_row "environments (live list)" "readable" "unreadable" "FAIL" "Settings > Environments" "GET repos/$REPO/environments -> .environments[].name ($(err_summary))"
else
  while IFS= read -r un; do
    [ -n "$un" ] || continue
    if printf '%s\n' "$ENV_NAMES" | grep -Fqx -- "$un"; then continue; fi
    unl=$(oneline "$un" 80)
    echo "  environment not in the config: $unl"
    add_row "environment $unl (not in config)" "absent" "present" "DRIFT" "Settings > Environments (declare it in the config, or delete it in the UI; --prune never deletes environments)" "GET repos/$REPO/environments -> .environments[].name"
    audit_list "environment $unl secrets" "repos/$REPO/environments/$(urlenc "$un")/secrets" '.secrets[].name' 0 "Settings > Environments > $unl"
  done <<< "$OUT"
fi
# Installed GitHub Apps: slug and whether this repo is included (needs a user token; else UNAVAILABLE).
audit_apps() {
  local apps list="" iid slug sel inc ui="Settings > Integrations > GitHub Apps (account level)"
  gget "user/installations" --paginate --jq '.installations[]|[.id,.app_slug,.repository_selection]|@tsv'
  if [ "$RC" -ne 0 ]; then
    add_row "installed GitHub Apps" "n/a (audit)" "unreadable" "UNAVAILABLE($(err_summary))" "$ui"; return 0
  fi
  apps=$OUT
  while IFS=$'\t' read -r iid slug sel; do
    [ -n "$iid" ] || continue
    if [ "$sel" = all ]; then inc=yes; else
      gget "user/installations/$iid/repositories" --paginate --jq '.repositories[].full_name'
      if [ "$RC" -eq 0 ] && printf '%s\n' "$OUT" | grep -Fqx -- "$REPO"; then inc=yes; else inc=no; fi
    fi
    list="${list:+$list,}$slug(repo:$inc)"
  done <<< "$apps"
  echo "  installed GitHub Apps: ${list:-none}"
  add_row "installed GitHub Apps (names only)" "n/a (audit)" "${list:-none}" PASS "$ui"
}
audit_apps
gget "repos/$REPO/pages"
if [ "$RC" -ne 0 ] && [ "$(http_status)" = 404 ]; then
  add_row "pages" "disabled" "disabled" PASS "Settings > Pages" "GET repos/$REPO/pages -> HTTP 404"
elif [ "$RC" -eq 0 ]; then
  add_row "pages" "disabled" "enabled" FAIL "Settings > Pages" "GET repos/$REPO/pages -> HTTP 200"
else
  add_row "pages" "disabled" "unreadable" "UNAVAILABLE($(err_summary))" "Settings > Pages" "GET repos/$REPO/pages -> HTTP $(http_status)"
fi
add_row "codespaces spend limit" "n/a (no change)" "user-level setting, not API-visible per repo" PASS "Account Settings > Billing and licensing > Budgets and alerts"

# --------------------------------------------------------------------- read-back
echo "== Read-back (re-GET of every setting) =="
UI_GEN="Settings > General"
chk_fields repo "repo" "repos/$REPO" "$REPO_DESIRED" "$UI_GEN" 1

gget "repos/$REPO/topics"
got=$(printf '%s' "$OUT" | jq -c '.names|sort' 2>/dev/null || echo '"unreadable"')
chk_val topics "topics" "$WANT_TOPICS" "$got" "Repo home > About (gear) > Topics" "" "GET repos/$REPO/topics -> .names (sorted)"

UI_DEP="Settings > Advanced Security (Code security) > Dependabot"
for ep in vulnerability-alerts automated-security-fixes; do
  chk_val "dep_$ep" "dependabot $ep" enabled "$(probe_enabled "repos/$REPO/$ep")" "$UI_DEP" "" "GET repos/$REPO/$ep -> HTTP 204/200 = enabled unless .enabled!=true or .paused==true; 404 = disabled; raw=$(oneline "$(cat "$TMP/probe.raw")" 120)"
done
gget "repos/$REPO"
for feat in secret_scanning secret_scanning_push_protection advanced_security; do
  got=$(printf '%s' "$OUT" | jq -r --arg f "$feat" '.security_and_analysis[$f].status // "absent"' 2>/dev/null || echo absent)
  # push protection depends on secret scanning: where that is plan-limited, a PATCH the API accepted reads back absent
  if [ "$feat" = secret_scanning_push_protection ] && [ "$got" != enabled ] && [ -f "$TMP/unav.sa_secret_scanning" ] && [ ! -f "$TMP/unav.sa_$feat" ]; then
    unav_set "sa_$feat" "plan: secret_scanning is unavailable ($(cat "$TMP/unav.sa_secret_scanning"))" > /dev/null
  fi
  chk_val "sa_$feat" "$feat" enabled "$got" "Settings > Advanced Security (Code security)" "" "GET repos/$REPO -> .security_and_analysis.$feat.status; raw .security_and_analysis=$(printf '%s' "$OUT" | jq -c '.security_and_analysis' 2>/dev/null | cut -c1-200)"
done
gget "repos/$REPO/dependency-graph/sbom"
add_row "dependency graph (SBOM probe)" "enabled" "$([ "$RC" -eq 0 ] && echo enabled || echo unverified)" \
  "$([ "$RC" -eq 0 ] && echo PASS || echo "UNAVAILABLE(no documented write endpoint; probe failed)")" "$UI_DEP" "GET repos/$REPO/dependency-graph/sbom -> HTTP status"
chk_val pvr "private vulnerability reporting" enabled "$(probe_enabled "repos/$REPO/private-vulnerability-reporting")" "Settings > Advanced Security (Code security) > Private vulnerability reporting" "" "GET repos/$REPO/private-vulnerability-reporting -> .enabled (404 = disabled)"

# chk_ruleset KEY DESIRED
chk_ruleset() {
  local key=$1 desired=$2 name id actual ui="Settings > Rules > Rulesets" k want got eq t
  name=$(printf '%s' "$desired" | jq -r .name)
  list_rulesets; id=""
  if [ "$RC" -eq 0 ]; then id=$(printf '%s' "$OUT" | jq -r --arg n "$name" '[.[]|select(.name==$n)][0].id // empty'); fi
  actual='{}'
  if [ -n "$id" ]; then gget "repos/$REPO/rulesets/$id"; if [ "$RC" -eq 0 ]; then actual=$(with_defaults "$OUT"); fi; fi
  add_row "ruleset $name exists" "present" "$([ -n "$id" ] && echo present || echo absent)" \
    "$(status_for "$key" "" "$([ -n "$id" ] && echo 1 || echo 0)")" "$ui" "GET repos/$REPO/rulesets?includes_parents=false -> .[].name (repository-owned)"
  # the apply step could not read the live ruleset and therefore wrote nothing: always a FAIL
  if [ -f "$TMP/getfail.$key" ] && [ ! -f "$TMP/readrow.$key" ]; then
    add_row "ruleset $name live read" "readable" "unreadable: $(oneline "$(cat "$TMP/getfail.$key")" 100)" "FAIL" "$ui (apply wrote nothing to this ruleset)" "GET repos/$REPO/rulesets/<id>"
  fi
  for k in target enforcement bypass_actors conditions; do
    want=$(printf '%s' "$desired" | jq -c --arg k "$k" '.[$k]')
    got=$(printf '%s' "$actual" | jq -c --arg k "$k" '.[$k]' 2>/dev/null) || got=null
    add_row "ruleset $name $k" "$want" "$got" "$(status_for "$key" "" "$(json_sub "$want" "$got")")" "$ui" "GET repos/$REPO/rulesets/${id:-<id>} -> .$k"
  done
  while IFS= read -r rule; do
    t=$(printf '%s' "$rule" | jq -r .type)
    got=$(printf '%s' "$actual" | jq -c --arg t "$t" '[.rules[]?|select(.type==$t)][0] // "absent"' 2>/dev/null) || got='"absent"'
    # compare only type+parameters
    got=$(printf '%s' "$got" | jq -c 'if type=="object" then {type,parameters}|with_entries(select(.value!=null)) else . end')
    eq=$(json_sub "$rule" "$got")
    add_row "ruleset $name rule $t" "$rule" "$got" "$(status_for "$key" "" "$eq")" "$ui" "GET repos/$REPO/rulesets/${id:-<id>} -> .rules[type==$t]{type,parameters}"
  done < <(printf '%s' "$desired" | jq -c '.rules[]')
  # live rules the config does not declare: DRIFT (kept by default, removed only with --prune)
  if [ -n "$id" ]; then
    for t in $(undeclared_rules "$actual" "$desired" | jq -r '.[].type'); do
      add_row "ruleset $name undeclared rule $t" "absent" "present" "DRIFT" "$ui (declare it in the config/template, or rerun with --prune)" "GET repos/$REPO/rulesets/$id -> .rules[].type"
    done
  fi
}
chk_ruleset ruleset_main "$MAIN_DESIRED"
chk_ruleset ruleset_tags "$TAGS_DESIRED"
chk_ruleset ruleset_tags_create "$TAGS_CREATE_DESIRED"
PENDING=0
if [ "$RC_LIST" = '[]' ]; then
  add_row "ruleset main-protection required_status_checks" "declare required_checks in catalog.settings.json" "not configured" "PENDING" "Settings > Rules > Rulesets"
  PENDING=1
fi

UI_ACT="Settings > Actions > General"
chk_fields actions_perm "actions.permissions" "repos/$REPO/actions/permissions" "$ACT_PERM" "$UI_ACT"
chk_fields actions_selected "actions.selected" "repos/$REPO/actions/permissions/selected-actions" "$SELECTED_DESIRED" "$UI_ACT"
chk_fields actions_workflow "actions.workflow" "repos/$REPO/actions/permissions/workflow" "$WORKFLOW_DESIRED" "$UI_ACT"
chk_fields actions_retention "actions.retention" "repos/$REPO/actions/permissions/artifact-and-log-retention" "$RETENTION_DESIRED" "$UI_ACT"
if [ "$IS_PRIVATE" -eq 1 ]; then
  chk_fields actions_fork "actions.fork_pr_private" "repos/$REPO/actions/permissions/fork-pr-workflows-private-repos" "$FORK_DESIRED" "$UI_ACT"
fi
while IFS= read -r e; do
  [ -n "$e" ] || continue
  ui="Settings > Environments > $e"
  ep="repos/$REPO/environments/$(urlenc "$e")"
  chk_fields "env_$e" "environment $e" "$ep" "$ENV_POLICY" "$ui"
  want_pol=$(want_policies "$e")
  env_policies "$ep"
  got='"unreadable"'
  if [ "$RC" -eq 0 ]; then got=$(printf '%s' "$OUT" | jq -c 'map({name,type})|sort_by(.type,.name)' 2>/dev/null) || got='"unreadable"'; fi
  if [ "$got" = "$want_pol" ]; then st=PASS
  elif printf '%s' "$got" | jq -e --argjson w "$want_pol" 'type=="array" and ($w-.)==[]' > /dev/null 2>&1; then st="DRIFT"
  else st=$(status_for "env_${e}_policy" "env_$e" 0); fi
  add_row "environment $e deploy policies" "$want_pol" "$got" "$st" "$ui" "GET $ep/deployment-branch-policies -> .branch_policies[]{name,type} (every type, paginated)"
  gget "$ep"
  envraw=$(printf '%s' "$OUT" | jq -c '.protection_rules' 2>/dev/null | cut -c1-250)
  if [ "$RC" -eq 0 ]; then nrev=$(env_rules "$OUT" reviewers); wt=$(env_rules "$OUT" wait); else nrev=unreadable; wt=unreadable; fi
  # can_admins_bypass: true lets a repo admin skip the environment's protection rules (reviewers, wait timer, branch
  # policy). Expected false. The API default is true, so an ABSENT field is not evidence of false: absent, true and
  # unreadable are all a FAIL (fail closed).
  if [ "$RC" -eq 0 ]; then
    bypass=$(printf '%s' "$OUT" | jq -r 'if has("can_admins_bypass") then (.can_admins_bypass|tostring) else "absent" end' 2> /dev/null) || bypass=unreadable
  else bypass=unreadable; fi
  case "$bypass" in
    false) bypass_st=PASS ;;
    *) bypass_st=$(status_for "env_${e}_can_admins_bypass" "env_$e" 0) ;;
  esac
  add_row "environment $e can_admins_bypass" "false" "$bypass" "$bypass_st" \
    "$ui > Allow administrators to bypass configured protection rules (untick it)" \
    "GET $ep -> .can_admins_bypass (absent is a FAIL: the API default is true)"
  chk_val "env_${e}_wait_timer" "environment $e wait_timer" "$(env_cfg "$e" '.wait_timer // 0')" "$wt" "$ui" "env_$e" \
    "GET $ep -> .protection_rules[type==wait_timer].wait_timer (0 if absent); raw .protection_rules=${envraw:-unreadable}"
  if [ "$(env_cfg "$e" '.owner_reviewer // false')" = true ]; then
    chk_val "env_${e}_reviewer" "environment $e required reviewer" ">=1" "$([ "$nrev" = 0 ] || [ "$nrev" = unreadable ] && echo "$nrev" || echo ">=1")" "$ui > Required reviewers" "env_$e" \
      "GET $ep -> count of .protection_rules[type==required_reviewers]; raw .protection_rules=${envraw:-unreadable}"
  else
    chk_val "env_${e}_reviewers" "environment $e required reviewers" 0 "$nrev" "$ui > Required reviewers" "env_$e" \
      "GET $ep -> count of .protection_rules[type==required_reviewers]; raw .protection_rules=${envraw:-unreadable}"
  fi
done <<< "$ENV_NAMES"

# ------------------------------------------------------------------ report
echo
render
if [ "$APPLY" -eq 1 ]; then
  REPORT_DIR=${REPORT_DIR:-$HOME/repo-settings-readbacks}
  mkdir -p "$REPORT_DIR"
  REPORT="$REPORT_DIR/repo-settings-readback-${OWNER}-${NAME}-$(date +%F).md"
  render > "$REPORT"
  echo "wrote $REPORT"
fi
if [ "$PENDING" -eq 1 ]; then
  echo "WARNING: no required status checks are declared; main is gated only by 'PR required' (PENDING)."
fi
if [ "$FAILS" -gt 0 ]; then
  if [ "$APPLY" -eq 1 ]; then echo "RESULT: FAIL ($FAILS)" >&2; exit 1; fi
  if [ -f "$TMP/invariant_block" ]; then
    echo "RESULT: dry-run, FAIL: a ruleset template does not protect the default branch / release tags (--apply would be refused; nothing was changed)" >&2
    exit 1
  fi
  if [ -f "$TMP/read_block" ]; then
    echo "RESULT: dry-run, FAIL: the live ruleset state could not be read, so the no-weaken guard did not run (--apply would be refused; nothing was changed)" >&2
    exit 1
  fi
  if [ -f "$TMP/weaken_block" ]; then
    echo "RESULT: dry-run, FAIL: a ruleset PUT would weaken the live ruleset (--apply would be refused; nothing was changed)" >&2
    exit 1
  fi
  echo "RESULT: dry-run, $FAILS setting(s) differ from intent (nothing was changed)"
  exit 0
fi
echo "RESULT: OK"
