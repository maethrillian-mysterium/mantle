#!/usr/bin/env bash
# ci-base-fresh.sh: the freshness guard of the ci-gate job. Fails unless the base SHA this run was started with
# (github.event.pull_request.base.sha) still equals the live tip of the base branch, read through the API with the
# read-only GITHUB_TOKEN. Re-running an old run replays its old payload and could otherwise leave a stale green as the
# latest ci-gate; once the base has moved the replayed base SHA differs and the gate goes red. Fails closed: an
# unreadable live tip is exit 2. It does not see a title or body edit made after the run (the `edited` trigger and the
# ruleset's strict mode cover that), only a moved base.
#   BASE_REF  github.event.pull_request.base.ref      REPO  github.repository
#   BASE_SHA  github.event.pull_request.base.sha      GH_TOKEN  the job's read-only token (read by gh)
set -uo pipefail
ref=${BASE_REF:-}
sha=${BASE_SHA:-}
repo=${REPO:-}
[[ $ref =~ ^[A-Za-z0-9._/-]+$ ]] || { echo "ci-base-fresh: bad or empty BASE_REF; refusing (fail closed)" >&2; exit 2; }
[[ $sha =~ ^[0-9a-f]{40}$ ]] || { echo "ci-base-fresh: bad or empty BASE_SHA; refusing (fail closed)" >&2; exit 2; }
[[ $repo =~ ^[A-Za-z0-9._-]+/[A-Za-z0-9._-]+$ ]] || { echo "ci-base-fresh: bad or empty REPO; refusing (fail closed)" >&2; exit 2; }
if ! live=$(gh api "repos/${repo}/commits/${ref}" --jq .sha 2> /dev/null) || ! [[ $live =~ ^[0-9a-f]{40}$ ]]; then
  echo "ci-base-fresh: cannot read the live tip of the base branch; refusing (fail closed)" >&2
  exit 2
fi
if [ "$live" != "$sha" ]; then
  echo "ci-base-fresh: the base branch has moved since this run's event (stale or re-run); push or update the PR to re-run" >&2
  exit 1
fi
echo "ci-base-fresh: base is current"
