#!/usr/bin/env bash
# ci-deps.sh: dependency vulnerability and license gate of the `deps` job in .github/workflows/ci.yml.
# Runs OSV-Scanner (digest-pinned image in $OSV_IMAGE) over every tracked lockfile, with the license allowlist in
# scripts/license-allowlist.txt. Any known vulnerability or disallowed/unknown license fails the job.
# Fail closed: a tracked package.json with no lockfile is a failure (installs would not be reproducible). With no
# package manifest at all (pre-scaffold) there is nothing to scan and the job passes with a notice.
# Exceptions for a specific vulnerability go in osv-scanner.toml at the repo root, each with a reason and expiry
# (https://google.github.io/osv-scanner/configuration/).
set -uo pipefail
here=$(dirname "${BASH_SOURCE[0]}")
image=${OSV_IMAGE:-}
[[ $image =~ @sha256:[0-9a-f]{64}$ ]] || { echo "ci-deps: OSV_IMAGE must be digest-pinned; refusing" >&2; exit 2; }

mapfile -t locks < <(git ls-files -- '*pnpm-lock.yaml' '*package-lock.json' '*yarn.lock' '*npm-shrinkwrap.json')
mapfile -t manifests < <(git ls-files -- 'package.json' '*/package.json')
if [ "${#locks[@]}" -eq 0 ]; then
  if [ "${#manifests[@]}" -gt 0 ]; then
    echo "::error::ci-deps: package.json is tracked but no lockfile is; commit the lockfile (fail closed)"
    exit 1
  fi
  echo "::notice::ci-deps: no package manifest or lockfile tracked yet; nothing to scan"
  exit 0
fi

allow=$(grep -vE '^\s*(#|$)' "$here/license-allowlist.txt" | tr -d ' ' | paste -sd, -)
[ -n "$allow" ] || { echo "ci-deps: empty license allowlist; refusing" >&2; exit 2; }
echo "ci-deps: scanning ${#locks[@]} lockfile(s)"
args=()
for l in "${locks[@]}"; do args+=(--lockfile "/repo/$l"); done
docker run --rm --user "$(id -u):$(id -g)" -e HOME=/tmp -v "$PWD:/repo:ro" -w /repo "$image" \
  scan source --licenses="$allow" "${args[@]}"
rc=$?
case $rc in
  0) echo "ci-deps: ok" ;;
  1) echo "::error::ci-deps: vulnerabilities or license violations found (see above)" ;;
  *) echo "::error::ci-deps: osv-scanner failed with exit $rc (fail closed)" ;;
esac
exit $rc
