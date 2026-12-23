#!/usr/bin/env bash
# ci-docs-only.sh: decide whether a PR changes documentation only. Prints docs_only=true|false (and appends it to
# $GITHUB_OUTPUT when set). It is true only when EVERY changed file matches the docs allowlist:
#   docs/**   specs/**   .specify/**   *.md at the repository root
# Anything else, including .github/, tools/, scripts/, apps/, packages/, ee/, package manifests and lockfiles,
# makes it false. Fail closed: no base or head, an unreadable diff, an empty diff or a path with a control character
# (newline, tab ...) gives false.
# Usage: ci-docs-only.sh BASE_SHA HEAD_SHA   (the diff is BASE...HEAD, run in a clone with full history)
set -uo pipefail
export LC_ALL=C

emit() { echo "docs_only=$1"; if [ -n "${GITHUB_OUTPUT:-}" ]; then echo "docs_only=$1" >> "$GITHUB_OUTPUT"; fi; }

base=${1:-}; head=${2:-}
if [ -z "$base" ] || [ -z "$head" ]; then echo "ci-docs-only: no base or head; assuming not docs-only" >&2; emit false; exit 0; fi
# --no-renames: a rename lists both paths, so moving a file out of docs/ is not hidden. The diff goes to a file so its
# exit status is checked, and the NUL-delimited list is read as is: a path is never split at a newline.
list=$(mktemp) || { emit false; exit 0; }
trap 'rm -f "$list"' EXIT
if ! git diff --name-only --no-renames -z "$base...$head" > "$list" 2> /dev/null; then
  echo "ci-docs-only: cannot compute the diff; assuming not docs-only" >&2; emit false; exit 0
fi
if [ ! -s "$list" ]; then echo "ci-docs-only: empty diff; assuming not docs-only" >&2; emit false; exit 0; fi
while IFS= read -r -d '' f || [ -n "$f" ]; do
  # a control character (newline, tab, escape, DEL ...) anywhere in a path is never documentation
  if [[ $f == *[[:cntrl:]]* ]]; then echo "ci-docs-only: a path holds a control character; assuming not docs-only" >&2; emit false; exit 0; fi
  case "$f" in
    docs/* | specs/* | .specify/*) ;; # git cannot store a '..' path component, so no traversal guard is needed
    */* | '') emit false; exit 0 ;;
    *.md) ;;
    *) emit false; exit 0 ;;
  esac
done < "$list"
emit true
