#!/usr/bin/env bash
# ci-push-emails.sh BEFORE AFTER: the push-to-main backstop of the commit-emails job. Runs check-commit-emails.sh over
# the pushed range BEFORE..AFTER (github.event.before / github.event.after), which includes the final squash commit
# and so the title and message typed in the merge dialog.
# Falls back to HEAD^..HEAD when BEFORE is all zeros (a new branch or first push) or the range cannot be read (a
# force push: BEFORE is no longer reachable). Fails closed (exit 2) when neither range can be scanned. Values come
# through arguments from env:, never through ${{ }} in run:.
set -uo pipefail
here=$(dirname "${BASH_SOURCE[0]}")
check="$here/check-commit-emails.sh"
before=${1:-}
after=${2:-}
if ! [[ $after =~ ^[0-9a-f]{40}$ ]]; then
  echo "ci-push-emails: the pushed commit is not a 40-hex SHA; refusing (fail closed)" >&2
  exit 2
fi
if [[ $before =~ ^[0-9a-f]{40}$ ]] && ! [[ $before =~ ^0+$ ]]; then
  if git rev-parse --verify --quiet "${before}^{commit}" > /dev/null; then
    # A rc of 1 (a bad address) is final; only an unreadable range (rc 2) falls back.
    bash "$check" --require-commits "${before}..${after}"
    rc=$?
    [ "$rc" -ne 2 ] && exit "$rc"
    echo "ci-push-emails: pushed range unreadable; falling back to the last commit" >&2
  else
    echo "ci-push-emails: previous tip not present (force push?); falling back to the last commit" >&2
  fi
else
  echo "ci-push-emails: no previous tip; falling back to the last commit" >&2
fi
if git rev-parse --verify --quiet "${after}^^{commit}" > /dev/null; then
  exec bash "$check" --require-commits "${after}^..${after}"
fi
echo "ci-push-emails: no readable range; refusing (fail closed)" >&2
exit 2
