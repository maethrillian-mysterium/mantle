// Fails if packages/contract/src/generated is stale relative to openapi.yaml.
// Tracked files: regenerate, then `git diff --exit-code`. Untracked (pre-first-commit): compare against a temp snapshot.
import { execFileSync, spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const DIR = 'packages/contract/src/generated';
const run = (cmd, args, opts = {}) => execFileSync(cmd, args, { stdio: 'inherit', ...opts });
const tracked = spawnSync('git', ['ls-files', '--error-unmatch', '--', DIR], { stdio: 'ignore' }).status === 0;

const snapshot = mkdtempSync(join(tmpdir(), 'mantle-generated-'));
try {
  if (existsSync(DIR)) cpSync(DIR, snapshot, { recursive: true });
  run('pnpm', ['--filter', '@mantle/contract', 'run', 'generate']);

  if (tracked) {
    const r = spawnSync('git', ['diff', '--exit-code', '--', DIR], { stdio: 'inherit' });
    if (r.status !== 0) {
      console.error(`check:generated: ${DIR} is stale. Run \`pnpm --filter @mantle/contract generate\` and commit.`);
      process.exit(1);
    }
  } else {
    const names = (d) => (existsSync(d) ? readdirSync(d).sort() : []);
    const before = names(snapshot);
    const after = names(DIR);
    const same =
      before.length > 0 &&
      JSON.stringify(before) === JSON.stringify(after) &&
      after.every((n) => readFileSync(join(snapshot, n), 'utf8') === readFileSync(join(DIR, n), 'utf8'));
    if (!same) {
      console.error(`check:generated: ${DIR} is stale or missing (compared against pre-regeneration copy).`);
      process.exit(1);
    }
  }
  console.log('check:generated: up to date');
} finally {
  rmSync(snapshot, { recursive: true, force: true });
}
