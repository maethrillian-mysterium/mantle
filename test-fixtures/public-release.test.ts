import { spawnSync } from 'node:child_process';
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const HOOK = '.claude/hooks/owner-only-release.mjs';
const runHook = (input: string) => spawnSync('node', [HOOK], { input, encoding: 'utf8' });
const hookStatus = (command: string) => runHook(JSON.stringify({ tool_name: 'Bash', tool_input: { command } })).status;

describe('owner-only release hook', () => {
  it.each([
    'gh release create v0.1.0 --generate-notes',
    'cd /tmp && GH_TOKEN=x gh release upload v0.1.0 a.tgz',
    'gh repo edit o/r --visibility private',
    'gh repo delete o/r --yes',
    'gh api -X PATCH repos/o/r -f private=true',
    'gh api repos/o/r/releases -f tag_name=v1',
    'gh api --method=PUT repos/o/r/rulesets/1 --input body.json',
    'gh api repos/o/r/git/refs -f ref=refs/tags/v1.0.0 -f sha=abc',
    'git push origin v0.1.0',
    'git -C mantle push origin refs/tags/v0.1.0',
    'git push origin :refs/tags/v0.1.0',
    'git push --tags',
    'git push \\\n  --follow-tags origin main',
    'pnpm -r publish --access public',
    'npm publish',
    'docker push ghcr.io/o/r:1',
    'docker buildx build . --push',
    'gh release -R o/r create v1',
    'gh -R o/r release new v1',
    'gh api -X DELETE repos/o/r',
    'gh api repos/o/r -X PATCH --input body.json',
    'gh api -XPUT repos/o/r/collaborators/x',
    'gh api -X DELETE repos/o/r/branches/main/protection',
    'gh api -X PUT orgs/o/teams/t/repos/o/r -f permission=admin',
    'gh api -X PUT teams/1/repos/o/r -f permission=admin',
    'gh --hostname github.com release create v1',
    'gh api "repos/o/r/releases?a=1&b=2" -X POST -f tag_name=v1',
    'gh api repos/o/r/releases -f name="x --method GET"',
    'git push origin HEAD:refs/tags/v0.1.0',
    'git push origin HEAD:v1.0.0',
    'git push origin tags/v1.0.0',
    'if true; then git push origin v0.1.0; fi',
    'for t in a; do gh release create $t; done',
    '{ gh release create v1; }',
    'timeout 60 /usr/bin/gh release create v1',
    'GH_TOKEN="a b" gh release create v1',
    'bash -c "gh release create v1"',
    'npm publish --dry-run=false',
    'npm publish --dry-run false',
    'npm exec --package @changesets/cli -- changeset publish',
    'pwsh -Command "gh release create v1"',
    'powershell.exe -NoProfile -c "npm publish"',
    'git push origin v-next',
    'npx changeset publish',
    'npx -p @changesets/cli changeset publish',
    'npx --package=@changesets/cli changeset publish',
    'corepack pnpm publish',
    'npx -y @changesets/cli@2 publish',
    'gh pr create --body "Blocks `npm publish`"',
    'url="$(gh release create v1)"',
    'V=$(cat v) gh release create "v$V"',
    '(cd x && git push origin v0.1.0-dev.1)',
    'git push origin "v$VERSION"',
    'sudo -u bob gh release create v1',
    'npm --tag next publish',
    'docker buildx build -o type=image,push=true .',
    'docker compose push',
    'docker buildx build --output type=registry .',
    'bash tools/repo-hardening/apply-repo-settings.sh o/r --apply',
  ])('RED-PROOF: blocks %s', (command) => {
    expect(hookStatus(command)).toBe(2);
  });

  it.each([
    'git push -u origin feat/v2-inbox',
    'git push origin claude/public-release-guard',
    'git tag -l',
    'gh release list',
    'gh release view v0.1.0',
    'gh repo view --json visibility',
    'gh api repos/o/r/releases',
    'gh api -X GET repos/o/r/releases -f per_page=1',
    'gh api repos/o/r/pulls -f title=x -f head=b',
    'git commit -m "docs: explain gh release create"',
    'npm publish --dry-run',
    'npm publish --dry-run --tag next',
    'npx -p typescript tsc --noEmit',
    'docker build .',
    'tools/public-release/check.sh',
    'git commit -m "docs: x\n\ngh release create is owner-only"',
    "gh pr create --title x --body 'Blocks `gh release create` and npm publish'",
    "cat > notes.md <<'EOF'\ngh release create v1\nEOF",
    "rg 'npm publish|docker push' docs",
    'git push origin refs/heads/v1.0-maintenance',
    'git push vendor main',
    'npm view publish',
    'docker build --cache-from type=registry,ref=ghcr.io/o/r:c .',
    "git commit -m \"$(cat <<'EOF'\nnpm publish is owner-only (see `docs`)\nEOF\n)\"",
    'case $x in a) echo "it\\"s" ;; esac',
    'npm run publish:check',
    "gh api repos/o/r/issues/1/comments -f body='see /releases and visibility=public'",
    'gh release create --help',
    'bash tools/repo-hardening/apply-repo-settings.sh o/r',
  ])('allows %s', (command) => {
    expect(hookStatus(command)).toBe(0);
  });

  it('fails closed on input it cannot read', () => {
    expect(runHook('not json').status).toBe(2);
    expect(runHook('{}').status).toBe(2);
  });

  it('allows a tool call that has no command', () => {
    expect(runHook('{"tool_name":"Monitor","tool_input":{}}').status).toBe(0);
  });

  it('stays fast on long input', () => {
    const started = Date.now();
    expect(hookStatus(`${'\n'.repeat(50_000)}${'git push '.repeat(20_000)}\ngh release create v1`)).toBe(2);
    expect(Date.now() - started).toBeLessThan(3000);
  });
});

describe('public release check', () => {
  const R = 'repos/o/r';
  const on = { status: 'enabled' };
  const main = `${R}/rules/branches/main`;
  const file = (name: string) => [`${R}/contents/${name}`, { size: 10 }];
  const files = ['README.md', 'LICENSE', 'SECURITY.md', 'CONTRIBUTING.md', 'CODE_OF_CONDUCT.md', '.github/CODEOWNERS'];
  const analysis = { commit_sha: 'abc', error: '' };
  const admin = { actor_id: 5, actor_type: 'RepositoryRole', bypass_mode: 'always' };
  const v = { ref_name: { include: ['refs/tags/v*'], exclude: [] } };
  const pullRequest = {
    required_approving_review_count: 1,
    require_code_owner_review: true,
    dismiss_stale_reviews_on_push: true,
    required_review_thread_resolution: true,
    allowed_merge_methods: ['squash'],
  };
  const statusChecks = { strict_required_status_checks_policy: true, required_status_checks: [{ context: 'ci-gate', integration_id: 15368 }] };
  const good: Record<string, unknown> = {
    ...Object.fromEntries(files.map(file)),
    [R]: { private: false, security_and_analysis: { secret_scanning: on, secret_scanning_push_protection: on } },
    [`${R}/secret-scanning/alerts`]: [],
    [`${R}/private-vulnerability-reporting`]: { enabled: true },
    [`${R}/dependabot/alerts`]: [],
    [`${R}/automated-security-fixes`]: { enabled: true, paused: false },
    [main]: [
      { type: 'deletion' },
      { type: 'non_fast_forward' },
      { type: 'required_linear_history' },
      { type: 'pull_request', parameters: pullRequest },
      { type: 'required_status_checks', parameters: statusChecks },
    ],
    [`${R}/rulesets`]: [1, 2, 3].map((id) => ({ id, enforcement: 'active' })),
    [`${R}/rulesets/1`]: { target: 'branch', conditions: {}, bypass_actors: [], rules: [{ type: 'pull_request' }] },
    [`${R}/rulesets/2`]: { target: 'tag', conditions: v, bypass_actors: [], rules: [{ type: 'update' }, { type: 'deletion' }, { type: 'non_fast_forward' }] },
    [`${R}/rulesets/3`]: { target: 'tag', conditions: v, bypass_actors: [admin], rules: [{ type: 'creation' }] },
    [`${R}/immutable-releases`]: { enabled: true },
    [`${R}/actions/permissions`]: { enabled: true, allowed_actions: 'selected', sha_pinning_required: true },
    [`${R}/actions/permissions/selected-actions`]: { github_owned_allowed: true, verified_allowed: false, patterns_allowed: ['ossf/scorecard-action@*'] },
    [`${R}/actions/permissions/workflow`]: { default_workflow_permissions: 'read', can_approve_pull_request_reviews: false },
    [`${R}/actions/permissions/fork-pr-contributor-approval`]: { approval_policy: 'all_external_contributors' },
    [`${R}/actions/runners`]: { total_count: 0 },
    [`${R}/commits/main/check-runs`]: { check_runs: [{ app: { slug: 'github-actions' }, conclusion: 'success' }] },
    [`${R}/commits/main`]: { sha: 'abc' },
    [`${R}/code-scanning/analyses`]: ['actions', 'javascript-typescript'].map((l) => ({ ...analysis, category: `/language:${l}` })),
    [`${R}/code-scanning/alerts`]: [],
    [`${R}/actions/workflows/scorecard.yml/runs`]: { workflow_runs: [{ conclusion: 'success', head_sha: 'abc' }] },
  };

  const withPullRequest = (change: object) =>
    (good[main] as { type: string }[]).map((r) => (r.type === 'pull_request' ? { ...r, parameters: { ...pullRequest, ...change } } : r));
  const withChecks = (change: object) => [...(good[main] as object[]).slice(0, 4), { type: 'required_status_checks', parameters: { ...statusChecks, ...change } }];

  let dir = '';
  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), 'public-release-'));
    // Stands in for `gh api PATH [--jq FILTER]`; a path without a fixture fails, like a 403.
    const stub = `#!/usr/bin/env bash
body=$(jq -ce --arg p "\${2%%\\?*}" 'if has($p) then .[$p] else error("403") end' "$FIXTURES") || exit 1
if [ "\${3:-}" = --jq ]; then jq -r "$4" <<< "$body"; else printf '%s' "$body"; fi
`;
    writeFileSync(join(dir, 'gh'), stub);
    chmodSync(join(dir, 'gh'), 0o755);
  });
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  const check = (change: Record<string, unknown>) => {
    const FIXTURES = join(dir, 'fixtures.json');
    writeFileSync(FIXTURES, JSON.stringify({ ...good, ...change }));
    const env = { ...process.env, FIXTURES, PATH: `${dir}${delimiter}${process.env.PATH}` };
    return spawnSync('bash', ['tools/public-release/check.sh', 'o/r'], { env, encoding: 'utf8' });
  };

  it('is READY when every setting matches', () => {
    const { stdout, status } = check({});
    expect(stdout).toContain('RESULT: READY');
    expect(status).toBe(0);
  });

  it.each([
    ['repository is public', R, { ...(good[R] as object), private: true }],
    ['secret scanning push protection', R, { private: false, security_and_analysis: { secret_scanning: on, secret_scanning_push_protection: { status: 'disabled' } } }],
    ['no open secret alerts', `${R}/secret-scanning/alerts`, [{}]],
    ['private vulnerability reporting', `${R}/private-vulnerability-reporting`, { enabled: false }],
    ['no open high or critical Dependabot alerts', `${R}/dependabot/alerts`, [{}]],
    ['Dependabot security updates', `${R}/automated-security-fixes`, { enabled: false, paused: false }],
    ['main: PR, code owner', main, (good[main] as object[]).slice(1)],
    ['main: PR, code owner', main, (good[main] as object[]).slice(0, 4)],
    ['main: PR, code owner', main, withChecks({ strict_required_status_checks_policy: false })],
    ['main: PR, code owner', main, withChecks({ required_status_checks: [{ context: 'ci-gate', integration_id: 1 }] })],
    ['main: PR, code owner', main, withPullRequest({ dismiss_stale_reviews_on_push: false })],
    ['main: PR, code owner', main, withPullRequest({ required_review_thread_resolution: false })],
    ['main: PR, code owner', main, withPullRequest({ allowed_merge_methods: ['squash', 'merge'] })],
    ['main: nobody can bypass', `${R}/rulesets/1`, { ...(good[`${R}/rulesets/1`] as object), bypass_actors: [admin] }],
    ['main: nobody can bypass', `${R}/rulesets/1`, { target: 'branch', conditions: {}, bypass_actors: [admin], rules: [{ type: 'required_linear_history' }] }],
    ['v* tags', `${R}/rulesets/2`, { ...(good[`${R}/rulesets/2`] as object), rules: ['creation', 'update', 'deletion', 'non_fast_forward'].map((type) => ({ type })) }],
    ['v* tags', `${R}/rulesets/2`, { ...(good[`${R}/rulesets/2`] as object), bypass_actors: [admin] }],
    ['v* tags', `${R}/rulesets/2`, { ...(good[`${R}/rulesets/2`] as object), rules: [{ type: 'update' }, { type: 'deletion' }] }],
    ['v* tags', `${R}/rulesets/3`, { ...(good[`${R}/rulesets/3`] as object), bypass_actors: [] }],
    ['v* tags', `${R}/rulesets/3`, { ...(good[`${R}/rulesets/3`] as object), rules: [{ type: 'required_signatures' }] }],
    ['v* tags', `${R}/rulesets/3`, { ...(good[`${R}/rulesets/3`] as object), bypass_actors: [{ ...admin, actor_id: 4 }] }],
    ['v* tags', `${R}/rulesets/2`, { ...(good[`${R}/rulesets/2`] as object), conditions: { ref_name: { include: ['refs/tags/x*'], exclude: [] } } }],
    ['releases are immutable', `${R}/immutable-releases`, { enabled: false }],
    ['Actions: allowlist', `${R}/actions/permissions`, { enabled: true, allowed_actions: 'all', sha_pinning_required: true }],
    ['Actions: allowlist', `${R}/actions/permissions`, { enabled: false, allowed_actions: 'selected', sha_pinning_required: true }],
    ['Actions: allowlist', `${R}/actions/permissions`, { enabled: true, allowed_actions: 'selected', sha_pinning_required: false }],
    ['Actions: read-only token', `${R}/actions/permissions/workflow`, { default_workflow_permissions: 'write', can_approve_pull_request_reviews: false }],
    ['Actions: outside contributors', `${R}/actions/permissions/fork-pr-contributor-approval`, { approval_policy: 'first_time_contributors' }],
    ['Actions: only GitHub', `${R}/actions/permissions/selected-actions`, { github_owned_allowed: true, verified_allowed: false, patterns_allowed: ['*'] }],
    ['Actions: only GitHub', `${R}/actions/permissions/selected-actions`, { github_owned_allowed: false, verified_allowed: false, patterns_allowed: [] }],
    ['no repository self-hosted runners', `${R}/actions/runners`, { total_count: 1 }],
    ['CI green on main', `${R}/commits/main/check-runs`, { check_runs: [] }],
    ['CI green on main', `${R}/commits/main/check-runs`, { check_runs: ['success', 'failure'].map((conclusion) => ({ app: { slug: 'github-actions' }, conclusion })) }],
    ['CodeQL has analysed', `${R}/commits/main`, { sha: 'newer' }],
    ['CodeQL has analysed the head of main', `${R}/code-scanning/analyses`, []],
    ['no open high code scanning alerts', `${R}/code-scanning/alerts`, [{}]],
    ['Scorecard ran on the head of main', `${R}/actions/workflows/scorecard.yml/runs`, { workflow_runs: [{ conclusion: 'success', head_sha: 'old' }] }],
    ['Scorecard ran on the head of main', `${R}/actions/workflows/scorecard.yml/runs`, { workflow_runs: [{ conclusion: 'startup_failure' }] }],
  ])('RED-PROOF: %s fails when broken', (name, path, body) => {
    const { stdout, status } = check({ [path]: body });
    expect(stdout.split('\n').some((line) => line.startsWith(`${'FAIL'.padEnd(9)}${name}`))).toBe(true);
    expect(status).toBe(1);
  });

  it('RED-PROOF: an admin bypass on another tag ruleset does not count for tag creation', () => {
    const { stdout } = check({
      [`${R}/rulesets/2`]: { target: 'tag', conditions: v, bypass_actors: [], rules: ['creation', 'update', 'deletion', 'non_fast_forward'].map((type) => ({ type })) },
      [`${R}/rulesets/3`]: { target: 'tag', conditions: v, bypass_actors: [admin], rules: [{ type: 'required_signatures' }] },
    });
    expect(stdout).toMatch(/^FAIL +v\* tags.*not restricted: creation$/m);
  });

  it('RED-PROOF: a hidden bypass list is UNKNOWN', () => {
    const { stdout, status } = check({ [`${R}/rulesets/2`]: { ...(good[`${R}/rulesets/2`] as object), bypass_actors: undefined } });
    expect(stdout).toMatch(/^UNKNOWN +v\* tags/m);
    expect(status).toBe(1);
  });

  it('RED-PROOF: a ruleset list that may have a second page is UNKNOWN', () => {
    const { stdout, status } = check({ [`${R}/rulesets`]: Array(100).fill({ id: 1, enforcement: 'active' }) });
    expect(stdout).toMatch(/^UNKNOWN +main: nobody can bypass/m);
    expect(status).toBe(1);
  });

  it.each([`${R}/dependabot/alerts`, `${R}/secret-scanning/alerts`, `${R}/code-scanning/alerts`])(
    'RED-PROOF: a non-list answer from %s is UNKNOWN',
    (path) => {
      expect(check({ [path]: {} }).stdout).toMatch(/^UNKNOWN /m);
    },
  );

  it.each(Object.keys(good))('RED-PROOF: an unreadable %s is never a pass', (path) => {
    const { stdout, status } = check({ [path]: undefined });
    expect(stdout).toMatch(/^(UNKNOWN|FAIL) /m);
    expect(status).toBe(1);
  });
});
