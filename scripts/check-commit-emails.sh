#!/usr/bin/env bash
# check-commit-emails.sh: fail when any author or committer email, or any address in a commit message, in a revision
# range is not a GitHub noreply form. Prints the short SHA and the failing field, never the address.
#
# Usage: check-commit-emails.sh [--require-commits] [RANGE]
#   RANGE given          check exactly that range (CI passes BASE..HEAD).
#   no RANGE, run by the pre-commit pre-push hook (PRE_COMMIT_FROM_REF and PRE_COMMIT_TO_REF set):
#                        check what the push sends, FROM..TO. An all-zero FROM (new branch) checks
#                        TO and every ancestor not already on the pushed-to remote's tracking refs.
#                        pre-commit sets no refs when the push includes a root commit: then the
#                        pushed local branch is checked the same way. Anything else fails closed.
#   no RANGE, run by hand: origin/main..HEAD (manual fallback only; never used by the hook).
#   --require-commits    an empty range is an error (exit 2) instead of "ok"; CI sets it, because
#                        a PR range is never legitimately empty. Locally, pushing an already-pushed
#                        ref is legitimate and an empty range stays ok.
#   --ident              commit-time check (pre-commit stage): check the identity the commit being
#                        made will carry (git var GIT_AUTHOR_IDENT / GIT_COMMITTER_IDENT). No range.
#   --text-env=NAME      scan the TEXT held in the environment variable NAME (the PR title or body, read from the event
#                        payload through env:, never through ${{ }} in run:) with the same scanner, instead of a range.
#                        Repeatable; the value is never echoed and the finding names only NAME. An unset NAME is
#                        exit 2 (fail closed); an empty one is fine (a PR may have no body). No range, no git needed.
# Exit: 0 all commits ok, 1 at least one bad email, 2 usage or git error (fails closed).
# Known limit: pre-commit hands a hook only the first ref of a multi-ref push (git push --all).
# Known limits of the address scan (scope decisions, not bugs): a dotless user@host (a pasted shell prompt), a bare
# IPv4 user@192.0.2.1, and an address wrapped across lines (or inside a tag that spans lines) are not seen. Markup around
# the at sign (backslash, emphasis, code, tags, comments, entities, %40, fullwidth, zero-width) is normalised away.
#
# Allowed (anything else fails):
#   <id>+<login>@users.noreply.github.com           ID form (also <id>+<login>[bot])
#   <login>@users.noreply.github.com                legacy form (also <login>[bot])
#   noreply@github.com                              GitHub web / squash-merge committer
#   noreply@anthropic.com                           public vendor address of the Claude co-author trailer (whole token only)
set -uo pipefail
set +x # an exported SHELLOPTS=xtrace must not trace addresses into stderr
# Byte semantics everywhere: under a UTF-8 locale grep treats a line with an invalid byte as binary and drops it, which
# would hide an address on that line. Every grep below also gets -a.
export LC_ALL=C

REQUIRE=0
IDENT=0
TEXT_VARS=()
RANGE=""
for arg in "$@"; do
  case "$arg" in
    -h | --help) sed -n '2,27p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'; exit 0 ;;
    --require-commits) REQUIRE=1 ;;
    --ident) IDENT=1 ;;
    --text-env=*) TEXT_VARS+=("${arg#--text-env=}") ;;
    -*) echo "check-commit-emails: unknown option '$arg'" >&2; exit 2 ;;
    *)
      if [ -n "$RANGE" ]; then echo "check-commit-emails: more than one range given" >&2; exit 2; fi
      RANGE=$arg ;;
  esac
done

ARG_RANGE=$RANGE
ZERO=0000000000000000000000000000000000000000
LOGARGS=()
if [ "${#TEXT_VARS[@]}" -gt 0 ]; then
  if [ -n "$RANGE" ] || [ "$IDENT" -eq 1 ] || [ "$REQUIRE" -eq 1 ]; then
    echo "check-commit-emails: --text-env takes no range, --ident or --require-commits" >&2; exit 2
  fi
elif [ -n "$RANGE" ]; then
  LOGARGS=("$RANGE")
elif [ -n "${PRE_COMMIT_REMOTE_NAME:-}" ] || [ -n "${PRE_COMMIT_FROM_REF:-}${PRE_COMMIT_TO_REF:-}" ]; then
  # Run by the pre-push hook: the refs being pushed decide the range, never the checked-out HEAD.
  REMOTE_NAME=${PRE_COMMIT_REMOTE_NAME:-}
  FROM=${PRE_COMMIT_FROM_REF:-}
  TO=${PRE_COMMIT_TO_REF:-${PRE_COMMIT_LOCAL_BRANCH:-}}
  if [ -z "$TO" ]; then
    echo "check-commit-emails: pre-push run without the ref being pushed; refusing (fail closed)" >&2
    exit 2
  fi
  case "$TO$FROM" in -*) echo "check-commit-emails: refusing a ref that starts with '-'" >&2; exit 2 ;; esac
  if [ "$TO" = "$ZERO" ]; then
    echo "check-commit-emails: nothing to check (branch deletion)"
    exit 0
  fi
  if [ -n "$FROM" ] && [ "$FROM" != "$ZERO" ]; then
    RANGE="$FROM..$TO"
    LOGARGS=("$RANGE")
  else
    # New branch (or whole tree): everything reachable from TO that the remote does not have.
    # Stale tracking refs only make this check more commits, never fewer.
    if [ -n "$REMOTE_NAME" ]; then NOT="--remotes=$REMOTE_NAME"; else NOT="--remotes"; fi
    # Never echo the remote name: a push by URL passes the URL, which can carry a token.
    RANGE="$TO --not <remote-tracking refs>"
    LOGARGS=("$TO" --not "$NOT")
  fi
else
  RANGE=origin/main..HEAD
  LOGARGS=("$RANGE")
fi

ALLOWED=(
  '^[0-9]+\+[A-Za-z0-9-]+(\[bot\])?@users\.noreply\.github\.com$'
  '^noreply@github\.com$'
  '^[A-Za-z0-9-]+(\[bot\])?@users\.noreply\.github\.com$'
)

ok_email() {
  local re
  for re in "${ALLOWED[@]}"; do
    if printf '%s' "$1" | grep -Eq "$re"; then return 0; fi
  done
  return 1
}

if [ "$IDENT" -eq 1 ]; then
  if [ -n "$ARG_RANGE" ] || [ "$REQUIRE" -eq 1 ]; then
    echo "check-commit-emails: --ident takes no range and no --require-commits" >&2
    exit 2
  fi
  IBAD=0
  for kind in AUTHOR COMMITTER; do
    if ! IDENT_LINE=$(git var "GIT_${kind}_IDENT" 2> /dev/null); then
      echo "check-commit-emails: cannot determine the $kind identity (set user.name and user.email); refusing (fail closed)" >&2
      exit 2
    fi
    # "Name <email> epoch tz": take the text between the last < and the following >.
    addr=${IDENT_LINE##*<}
    addr=${addr%%>*}
    ok_email "$addr" || { echo "FAIL pending commit $(printf '%s' "$kind" | tr '[:upper:]' '[:lower:]') email is not a GitHub noreply address"; IBAD=$((IBAD + 1)); }
  done
  if [ "$IBAD" -gt 0 ]; then
    echo "check-commit-emails: $IBAD bad identity field(s). Fix: git config user.email '<id>+<login>@users.noreply.github.com' (and unset GIT_AUTHOR_EMAIL / GIT_COMMITTER_EMAIL if exported)." >&2
    exit 1
  fi
  echo "check-commit-emails: pending commit identity ok"
  exit 0
fi

SHAS=""
NEXPECT=0
if [ "${#TEXT_VARS[@]}" -eq 0 ]; then
  export GIT_NO_REPLACE_OBJECTS=1 # a local `git replace` must not hide the pushed object from the check
  SHAS=$(git rev-list "${LOGARGS[@]}" -- 2> /dev/null) || {
    echo "check-commit-emails: cannot read range '$RANGE' (fetch it first, for example: git fetch origin main; in CI use fetch-depth: 0)" >&2
    exit 2
  }
  if [ -n "$SHAS" ] && [ "$(grep -Evc '^[0-9a-f]{40}$' <<< "$SHAS")" -ne 0 ]; then
    echo "check-commit-emails: unexpected git output while listing '$RANGE'; refusing to continue" >&2; exit 2
  fi
  NEXPECT=0
  [ -z "$SHAS" ] || NEXPECT=$(grep -c '' <<< "$SHAS")
fi
BAD=0
N=0
# An address is searched for INSIDE the message, as a substring, so markup, punctuation or any other character next to
# it (_ / ~ # & an em dash, an ellipsis, a leading slash) cannot hide it. The domain must end in a letters-only TLD:
# action@v5, stash@{0}, image@sha256:..., pkg@1.2.3 and @mentions have no such substring.
ADDR_SUBSTR='[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}'
# A looser second rule, also fail closed: a token around an @ that holds a byte above 0x7F and a dot after the @
# (non-ASCII local part or domain), or an IP literal (@[...]). The shape rule cannot see those.
AT_TOKEN="[^[:space:]<>(),\"';:]*@[^[:space:]<>(),\"';]*"
# GitHub's public Dependabot sign-off address, kept in two parts on purpose: it is not a contact address of this repo
DEPENDABOT_SIGNOFF="support@""github.com"
# The mandatory Claude co-author trailer carries a public vendor address, not a personal one. It is removed from the
# scan only as a whole address token (case-insensitive): the characters before and after it must not be address
# characters or an @, so noreply@anthropic.com.evil, xnoreply@anthropic.com and an address glued to another address
# are all still scanned and fail. Bracket classes, not sed's I flag, so BSD sed behaves the same.
VENDOR_NOREPLY='[Nn][Oo][Rr][Ee][Pp][Ll][Yy]@[Aa][Nn][Tt][Hh][Rr][Oo][Pp][Ii][Cc]\.[Cc][Oo][Mm]'
VENDOR_EDGE='[^A-Za-z0-9._%+@-]'
fail() { echo "FAIL $1 $2 is not a GitHub noreply address"; BAD=$((BAD + 1)); }
scan_error() { echo "check-commit-emails: the message scan failed (grep error); refusing to continue" >&2; exit 2; }
refuse() { echo "check-commit-emails: unexpected git output for $1; refusing to continue" >&2; exit 2; }

# normalise_markup: a copy of the text with the markup that can sit around an at sign removed, so a second scan sees
# what a reader sees. Maps `&#64;`, `&#x40;`, `&commat;`, `%40` and the fullwidth at sign U+FF20 to an at sign (and `&#46;` to a
# dot), deletes zero-width characters (U+200B-U+200D, U+2060, U+FEFF) and the soft hyphen, deletes every <...> tag or
# comment (`<span>@</span>`, `@<!-- -->`), then deletes the markdown characters \\ * ` ~. The raw text is scanned too, so
# this only ever adds findings. A line-spanning tag or comment is a known limit.
normalise_markup() {
  local zw=$'\xe2\x80\x8b|\xe2\x80\x8c|\xe2\x80\x8d|\xe2\x81\xa0|\xef\xbb\xbf|\xc2\xad'
  local fw=$'\xef\xbc\xa0'
  printf '%s\n' "$1" | sed -E \
    -e "s/($zw)//g" \
    -e "s/&#0*64;|&#[xX]0*40;|&[cC][oO][mM][mM][aA][tT];|%40|$fw/@/g" \
    -e 's/&#0*46;|&#[xX]0*2[eE];/./g' \
    -e 's/<[^>]*>//g' \
    -e 's/[\\*`~]//g'
}

# scan_tokens LABEL TEXT: the two address rules over one text. Sets SCAN_HIT=1 when it counted a finding.
scan_tokens() {
  local hit=0 rc toks tok short=$1 msg=$2
  case "$msg" in
    *@*)
      rc=0; toks=$(grep -aEo "$ADDR_SUBSTR" <<< "$msg") || rc=$?
      [ "$rc" -le 1 ] || scan_error
      while IFS= read -r tok; do
        [ -n "$tok" ] || continue
        ok_email "$tok" || { fail "$short" "trailer or message-body email"; hit=1; }
      done <<< "$toks"
      if [ "$hit" -eq 0 ]; then
        rc=0; toks=$(grep -aEo "$AT_TOKEN" <<< "$msg") || rc=$?
        [ "$rc" -le 1 ] || scan_error
        while IFS= read -r tok; do
          [ -n "$tok" ] || continue
          if [[ $tok == *@\[* ]] || { [[ $tok =~ [^\ -~] ]] && [[ $tok == *@*.* ]]; }; then
            fail "$short" "trailer or message-body email"; hit=1; break
          fi
        done <<< "$toks"
      fi
      ;;
  esac
  SCAN_HIT=$hit
}

# scan_msg LABEL TEXT: scan one message (or PR text) for address-shaped tokens; counts a finding per failing token via
# fail. Never prints the text. The raw text first, then the markup-normalised copy (fail closed on any error).
scan_msg() {
  local norm msg=$2 rc
  local short=$1
  # GitHub's own Dependabot sign-off line (a public, non-personal address) is removed whole before the scan; the
  # match is the exact full line, so it cannot hide another address.
  rc=0; msg=$(grep -aFvx -- "Signed-off-by: dependabot[bot] <$DEPENDABOT_SIGNOFF>" <<< "$msg") || rc=$?
  [ "$rc" -le 1 ] || scan_error
  # The Claude co-author trailer address (see VENDOR_NOREPLY): two passes, so two adjacent trailers sharing one
  # delimiter are both removed.
  msg=$(sed -E -e "s/(^|$VENDOR_EDGE)$VENDOR_NOREPLY($|$VENDOR_EDGE)/\1\2/g" -e "s/(^|$VENDOR_EDGE)$VENDOR_NOREPLY($|$VENDOR_EDGE)/\1\2/g" <<< "$msg") || scan_error
  scan_tokens "$short" "$msg"
  if [ "$SCAN_HIT" -eq 0 ]; then
    norm=$(normalise_markup "$msg") || scan_error
    scan_tokens "$short" "$norm"
  fi
}

# --text-env: the PR title and body, scanned with the same scanner. No git involved.
if [ "${#TEXT_VARS[@]}" -gt 0 ]; then
  for name in "${TEXT_VARS[@]}"; do
    [[ $name =~ ^[A-Za-z_][A-Za-z0-9_]*$ ]] || { echo "check-commit-emails: --text-env needs a variable name" >&2; exit 2; }
    [ -n "${!name+x}" ] || { echo "check-commit-emails: $name is not set; refusing (fail closed)" >&2; exit 2; }
    fail_text=$BAD
    scan_msg "$name" "${!name}"
    [ "$BAD" -eq "$fail_text" ] && echo "check-commit-emails: $name ok"
  done
  if [ "$BAD" -gt 0 ]; then
    echo "check-commit-emails: $BAD address-shaped token(s) in the PR text. Edit the PR title or description and remove them; nothing was printed on purpose." >&2
    exit 1
  fi
  exit 0
fi

# One git pass over the listed commits, in the listed order. Record: sha US author-email US committer-email US
# raw-message RS. The raw message holds every trailer shape (Co-authored-by, Signed-off-by, Reviewed-by, Cc, a
# trailer in the last paragraph, an address in the body) and is scanned for address-shaped tokens.
if [ -n "$SHAS" ]; then
  exec 3<<< "$SHAS"
  US=$'\x1f'; RS=$'\x1e'
  while IFS= read -r -d "$RS" rec; do
    rec=${rec#$'\n'} # git log separates records with a newline
    read -r exp <&3 || refuse "the commit list"
    case "$rec" in *"$US"*"$US"*"$US"*) ;; *) refuse "${exp:0:7}" ;; esac
    sha=${rec%%"$US"*}; rest=${rec#*"$US"}
    ae=${rest%%"$US"*}; rest=${rest#*"$US"}
    ce=${rest%%"$US"*}; msg=${rest#*"$US"}
    [ "$sha" = "$exp" ] || refuse "${exp:0:7}"
    short=${sha:0:7}
    N=$((N + 1))
    ok_email "$ae" || fail "$short" "author email"
    ok_email "$ce" || fail "$short" "committer email"
    scan_msg "$short" "$msg"
  done < <(git log --no-walk=unsorted --stdin --no-show-signature --no-mailmap --format="%H${US}%ae${US}%ce${US}%B${RS}" <<< "$SHAS" 2> /dev/null)
  exec 3<&-
  [ "$N" -eq "$NEXPECT" ] || { echo "check-commit-emails: read $N of $NEXPECT commits in '$RANGE'; refusing to continue" >&2; exit 2; }
fi

if [ "$REQUIRE" -eq 1 ] && [ "$N" -eq 0 ]; then
  echo "check-commit-emails: no commits in range '$RANGE' (--require-commits); an empty or wrong range must not pass" >&2
  exit 2
fi

if [ "$BAD" -gt 0 ]; then
  echo "check-commit-emails: $BAD bad field(s) in $N commit(s) of $RANGE. Fix: git config user.email '<id>+<login>@users.noreply.github.com', then rewrite those commits (git rebase -r --exec 'git commit --amend --no-edit --reset-author' <base>)." >&2
  exit 1
fi
echo "check-commit-emails: $N commit(s) in $RANGE ok"
