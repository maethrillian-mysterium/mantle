#!/usr/bin/env bash
# email-privacy.sh: check (and optionally fix) commit-email privacy for the signed-in GitHub account.
# Needs: bash (3.2+ ok), git, gh (logged in), jq.
#
# Usage: email-privacy.sh [--apply] [--tsv] [--repo-dir DIR | --no-repo]
#   (default)      read-only checks, human-readable rows
#   --apply        also PATCH user/email/visibility=private when the primary email is not private
#   --tsv          emit 6 tab-separated columns (setting, intended, actual, result, UI path, API field)
#                  for apply-repo-settings.sh
#   --repo-dir DIR repo whose local git config is also checked (default: current directory)
#   --no-repo      do not look at any repo: the in-repo row is MANUAL (used by apply-repo-settings.sh when it
#                  was not given --repo-dir, so it never describes the operator's cwd instead of the target)
#
# What is checked is the EFFECTIVE identity, the one git would write into a commit: `git var
# GIT_AUTHOR_IDENT` and `git var GIT_COMMITTER_IDENT`, once outside any repo (cd /, so only the global
# config, its include/includeIf files and the GIT_*_EMAIL / EMAIL env vars count) and once inside
# --repo-dir (repo config, includeIf by directory). Only the text between < > is used, and never printed.
#
# Rows: PASS, FAIL, MANUAL. Exit 1 when any row is FAIL. The script NEVER prints an email address
# or a host name: it prints only whether a value matches the noreply pattern, and the primary
# email's `visibility` field.
set -uo pipefail
set +x # an exported SHELLOPTS=xtrace must not trace identity values into stderr

NOREPLY_RE='^[0-9]+\+[A-Za-z0-9-]+@users\.noreply\.github\.com$'
APPLY=0
TSV=0
REPO_DIR=.
NO_REPO=0
while [ $# -gt 0 ]; do
  case "$1" in
    --apply) APPLY=1 ;;
    --tsv) TSV=1 ;;
    --repo-dir)
      [ $# -ge 2 ] || { echo "--repo-dir needs a value" >&2; exit 2; }
      REPO_DIR=$2; shift ;;
    --no-repo) NO_REPO=1 ;;
    -h | --help) sed -n '2,21p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) echo "unknown argument: $1" >&2; exit 2 ;;
  esac
  shift
done
command -v git > /dev/null || { echo "git not found" >&2; exit 2; }
command -v gh > /dev/null || { echo "gh not found" >&2; exit 2; }
command -v jq > /dev/null || { echo "jq not found" >&2; exit 2; }

TMPD=$(mktemp -d)
trap 'rm -rf "$TMPD"' EXIT
FAILS=0

UI_EMAILS="Settings > Emails (profile menu > Settings > Access > Emails)"
HINT="gh auth refresh -s user"

emit() { # SETTING INTENDED ACTUAL RESULT UI API
  case "$4" in FAIL*) FAILS=$((FAILS + 1)) ;; esac
  if [ "$TSV" -eq 1 ]; then
    printf '%s\t%s\t%s\t%s\t%s\t%s\n' "$1" "$2" "$3" "$4" "$5" "$6"
  else
    printf '%-6s %s: %s (want: %s)\n' "$4" "$1" "$3" "$2"
    [ "$4" != MANUAL ] || printf '       UI: %s\n' "$5"
  fi
}
http_status() { sed -n 's/.*(HTTP \([0-9][0-9][0-9]\)).*/\1/p' "$TMPD/err" | tail -1; }
lower() { printf '%s' "$1" | tr '[:upper:]' '[:lower:]'; }

# ---- login and numeric id of the signed-in account (the only identity the noreply address may name)
LOGIN=""
GHID=""
if GHU=$(gh api user --jq '[.login,(.id|tostring)]|@tsv' 2> "$TMPD/err" < /dev/null); then
  LOGIN=${GHU%%$'\t'*}; GHID=${GHU#*$'\t'}
  if ! { printf '%s' "$LOGIN" | grep -Eq '^[A-Za-z0-9-]+$' && printf '%s' "$GHID" | grep -Eq '^[0-9]+$'; }; then LOGIN=""; GHID=""; fi
fi

# ident_email DIR KIND(AUTHOR|COMMITTER): the email git would use, text between < > only. Empty when
# git cannot resolve an identity. A name is supplied because only the address matters here.
ident_email() {
  local out
  out=$(cd "$1" 2> /dev/null && GIT_AUTHOR_NAME=n GIT_COMMITTER_NAME=n git var "GIT_$2_IDENT" 2> /dev/null < /dev/null) || return 0
  out=${out#*<}; printf '%s' "${out%%>*}"
}

# check_email LABEL AUTHOR_EMAIL COMMITTER_EMAIL REQUIRED(1|0) EXPLICIT(1|0) CFGVALUE: values are never printed
check_email() {
  local required=$4 explicit=$5 cfg=$6 want="ID+login@users.noreply.github.com, login and id = signed-in account" got="" res=PASS v vlogin vid
  local name="git user.email ($1)" api="git var GIT_AUTHOR_IDENT / GIT_COMMITTER_IDENT; gh api user --jq .login,.id"
  if [ "$explicit" -eq 0 ]; then
    if [ "$required" -eq 1 ]; then
      emit "$name" "$want" "unset (git would derive an address from the host name)" FAIL "git config --global user.email <ID>+<login>@users.noreply.github.com" "$api"
      return
    fi
  fi
  case "$cfg" in *$'\n'*) emit "$name" "$want" "config value spans several lines" FAIL "git config --global user.email <ID>+<login>@users.noreply.github.com" "$api"; return ;; esac
  for v in "$2" "$3"; do
    if [ -z "$v" ]; then got="identity cannot be resolved (git var failed)"; res=FAIL; break; fi
    if ! printf '%s' "$v" | grep -Eq "$NOREPLY_RE"; then got="does NOT match the noreply pattern"; res=FAIL; break; fi
    if [ -z "$LOGIN" ]; then got="matches the pattern; login unverified (gh api user failed)"; res=FAIL; break; fi
    vlogin=${v#*+}; vlogin=${vlogin%@*}; vid=${v%%+*}
    if [ "$(lower "$vlogin")" != "$(lower "$LOGIN")" ]; then got="matches the pattern but names a different login"; res=FAIL; break; fi
    if [ "$vid" != "$GHID" ]; then got="matches the pattern but names a different id"; res=FAIL; break; fi
  done
  if [ "$res" = PASS ]; then
    if [ "$explicit" -eq 0 ]; then got="unset (inherits global)"; else got="matches the noreply pattern and the signed-in login"; fi
  else
    [ "$2" = "$3" ] || got="$got (author or committer identity)"
  fi
  emit "$name" "$want" "$got" "$res" "git config --global user.email \"\$(gh api user --jq '(.id|tostring)+\"+\"+.login')@users.noreply.github.com\"" "$api"
}

# global scope: outside any repo, so only the global config (with its includes) and the env vars count
GCFG=$(git config --global --includes user.email 2> /dev/null || true)
GEXPL=0
if [ -n "$GCFG" ] || [ -n "${GIT_AUTHOR_EMAIL:-}" ] || [ -n "${GIT_COMMITTER_EMAIL:-}" ] || [ -n "${EMAIL:-}" ]; then GEXPL=1; fi
check_email global "$(ident_email / AUTHOR)" "$(ident_email / COMMITTER)" 1 "$GEXPL" "$GCFG"
if [ "$NO_REPO" -eq 1 ]; then
  emit "git user.email (repo-local)" "checked inside the target repo" "not checked (no --repo-dir given)" MANUAL "run again with --repo-dir <clone of the target repo>" "git -C <repo> var GIT_AUTHOR_IDENT"
elif git -C "$REPO_DIR" rev-parse --git-dir > /dev/null 2>&1; then
  LCFG=$(git -C "$REPO_DIR" config --local user.email 2> /dev/null || true)
  LEXPL=0; [ -z "$LCFG" ] || LEXPL=1
  check_email "repo-local" "$(ident_email "$REPO_DIR" AUTHOR)" "$(ident_email "$REPO_DIR" COMMITTER)" 0 "$LEXPL" "$LCFG"
else
  emit "git user.email (repo-local)" "checked inside the target repo" "not checked (not a git repo)" MANUAL "run again with --repo-dir <repo>" "git -C <repo> var GIT_AUTHOR_IDENT"
fi

# ---- primary email visibility (prints the visibility field only)
VIS_JQ='[.[]|select(.primary==true)][0].visibility // "unknown"'
read_vis() {
  local v
  if v=$(gh api user/emails --jq "$VIS_JQ" 2> "$TMPD/err" < /dev/null); then
    case "$v" in private | public | unknown) VIS=$v ;; *) VIS=unexpected ;; esac
    VIS_ERR=""
  else VIS=unreadable; VIS_ERR="HTTP $(http_status)"; fi
}
read_vis
VIS_API="GET user/emails -> primary entry .visibility (address never printed); fix: PATCH user/email/visibility -f visibility=private"
if [ "$VIS" != private ] && [ "$APPLY" -eq 1 ] && [ "$VIS" != unreadable ]; then
  if gh api -X PATCH user/email/visibility -f visibility=private > /dev/null 2> "$TMPD/err" < /dev/null; then
    echo "  PATCH user/email/visibility done" >&2; read_vis
  else
    echo "  PATCH user/email/visibility FAILED: HTTP $(http_status). Token lacks scope? Run: $HINT" >&2
  fi
fi
case "$VIS" in
  private) emit "primary email visibility" private private PASS "$UI_EMAILS > Keep my email addresses private" "$VIS_API" ;;
  unreadable) emit "primary email visibility" private "unreadable ($VIS_ERR); try: $HINT" FAIL "$UI_EMAILS > Keep my email addresses private" "$VIS_API" ;;
  *) emit "primary email visibility" private "$VIS" FAIL "$UI_EMAILS > Keep my email addresses private (or rerun with --apply; needs scope: $HINT)" "$VIS_API" ;;
esac

# ---- the push block has no API
emit "block command line pushes that expose my email" "enabled" "not readable or settable by API; verify in the UI" MANUAL \
  "$UI_EMAILS > Block command line pushes that expose my email" "none (no REST endpoint documented)"

[ "$FAILS" -eq 0 ] || exit 1
exit 0
